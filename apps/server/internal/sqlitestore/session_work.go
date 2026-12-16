package sqlitestore

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strconv"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/runtimes"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func (s *Store) setupSessionWork(ctx context.Context) error {
	for _, statement := range []string{
		`CREATE TABLE IF NOT EXISTS session_work (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, session_id TEXT NOT NULL, device_id TEXT NOT NULL, payload_json TEXT NOT NULL, change_seq INTEGER NOT NULL DEFAULT 0)`,
		`CREATE INDEX IF NOT EXISTS session_work_thread ON session_work(thread_id)`,
		`CREATE INDEX IF NOT EXISTS session_work_device ON session_work(device_id)`,
		`CREATE INDEX IF NOT EXISTS session_work_session ON session_work(session_id)`,
		// Only shared work names related sessions; listSessionWork parses
		// those few payloads instead of every one (sessionWorkRelatedSQL).
		`CREATE INDEX IF NOT EXISTS session_work_related ON session_work(id) WHERE ` + sessionWorkRelatedSQL,
		`CREATE TABLE IF NOT EXISTS session_work_scopes (thread_id TEXT PRIMARY KEY, stopped INTEGER NOT NULL DEFAULT 0)`,
		`CREATE TABLE IF NOT EXISTS session_work_operations (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, request_json TEXT NOT NULL, payload_json TEXT NOT NULL)`,
		`CREATE INDEX IF NOT EXISTS session_work_operations_thread ON session_work_operations(thread_id)`,
		`CREATE TABLE IF NOT EXISTS session_work_runs (id TEXT PRIMARY KEY, work_id TEXT NOT NULL, payload_json TEXT NOT NULL)`,
		`CREATE INDEX IF NOT EXISTS session_work_runs_work ON session_work_runs(work_id)`,
		`CREATE TABLE IF NOT EXISTS session_work_coverage (device_id TEXT PRIMARY KEY, payload_json TEXT NOT NULL)`,
	} {
		if _, err := s.conn().ExecContext(ctx, statement); err != nil {
			return err
		}
	}
	return nil
}

func workKey(parts ...string) string {
	hash := sha256.New()
	for _, p := range parts {
		hash.Write([]byte(p))
		hash.Write([]byte{0})
	}
	return hex.EncodeToString(hash.Sum(nil))[:32]
}

func (s *Store) SessionWorkSources(ctx context.Context, id string) ([]store.AgentSession, error) {
	return listJSON[store.AgentSession](ctx, s.reader(), `SELECT json_remove(payload_json,'$.events','$.response') FROM agent_sessions WHERE id=?`, id)
}

// SessionWorkSourcesOf is SessionWorkSources of many roots in one read.
func (s *Store) SessionWorkSourcesOf(ctx context.Context, ids []string) ([]store.AgentSession, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	listed, err := json.Marshal(ids)
	if err != nil {
		return nil, err
	}
	return listJSON[store.AgentSession](ctx, s.reader(), `SELECT json_remove(payload_json,'$.events','$.response') FROM agent_sessions WHERE id IN (SELECT value FROM json_each(?))`, string(listed))
}

func (s *Store) ListSessionWork(ctx context.Context, threadID, deviceID string) (store.SessionWorkList, error) {
	return s.listSessionWork(ctx, threadID, deviceID, true)
}

// sessionWorkRelatedSQL selects work whose payload names related sessions.
// It must match the session_work_related index text for SQLite to use it.
const sessionWorkRelatedSQL = `instr(payload_json,'"relatedSessionIds"')>0`

// sessionWorkThreadSQL lists a thread's work: its own, its sessions', and
// shared work linked to it. Each branch is an index lookup; one WHERE joining
// them with OR scans every row and parses every payload as JSON (DEV-060).
const sessionWorkThreadSQL = `SELECT payload_json FROM session_work WHERE id IN (
 SELECT id FROM session_work WHERE thread_id=?1
 UNION SELECT id FROM session_work WHERE session_id=?1
 UNION SELECT id FROM session_work WHERE ` + sessionWorkRelatedSQL + ` AND EXISTS (SELECT 1 FROM json_each(session_work.payload_json,'$.relatedSessionIds') link WHERE link.value=?1))`

// Archive projects legacy exit evidence without persisting read repairs.
// Its reads take no write decision (a repair is decided again inside
// SaveSessionWork's transaction), so they run on the read pool and a
// device's list of thousands of items does not hold the writer.
func (s *Store) listSessionWork(ctx context.Context, threadID, deviceID string, persistRepairs bool) (store.SessionWorkList, error) {
	result := store.SessionWorkList{Items: []store.SessionWork{}, Operations: []store.WorkOperation{}, Coverage: map[string]string{"hostSchedules": "not_observed", "processes": "not_observed"}}
	query := sessionWorkThreadSQL
	arg := threadID
	if deviceID != "" {
		query = `SELECT payload_json FROM session_work WHERE device_id = ?`
		arg = deviceID
	}
	err := scanRows(ctx, s.reader(), query+` ORDER BY id`, func(rows *sql.Rows) error {
		var raw string
		if err := rows.Scan(&raw); err != nil {
			return err
		}
		var item store.SessionWork
		if err := json.Unmarshal([]byte(raw), &item); err != nil {
			return err
		}
		result.Items = append(result.Items, item)
		return nil
	}, arg)
	if err != nil {
		return result, err
	}
	// Older imports may already contain explicit exit evidence, while their
	// task IDs disappeared from the latest native snapshot. Repair from the
	// retained evidence as well; rereading the transcript cannot rediscover them.
	// Save rechecks the current generation/observation inside its transaction.
	currentNative := map[string]string{}
	for index, item := range result.Items {
		candidate := item
		if confirmNativeWorkHistory(&candidate, item) {
			if !persistRepairs {
				result.Items[index] = candidate
				continue
			}
			saved, saveErr := s.SaveSessionWork(ctx, item)
			if saveErr != nil {
				return result, saveErr
			}
			result.Items[index] = saved
			continue
		}
		if !supersededNativeWorkCandidate(item) {
			continue
		}
		native, known := currentNative[item.SessionID]
		if !known {
			native, err = sessionNativeID(ctx, s.reader(), item.SessionID)
			if err != nil {
				return result, err
			}
			currentNative[item.SessionID] = native
		}
		if !endSupersededNativeWork(&candidate, native, time.Now().UTC()) {
			continue
		}
		if persistRepairs {
			if candidate, err = s.endSupersededSessionWork(ctx, item.ID); err != nil {
				return result, err
			}
		}
		result.Items[index] = candidate
	}
	coverageDevice := deviceID
	if coverageDevice == "" && threadID != "" {
		_ = s.reader().QueryRowContext(ctx, `SELECT device_id FROM agent_sessions WHERE id=?`, threadID).Scan(&coverageDevice)
	}
	if coverageDevice == "" && len(result.Items) > 0 {
		coverageDevice = result.Items[0].DeviceID
	}
	var coverageRaw string
	if err := s.reader().QueryRowContext(ctx, `SELECT payload_json FROM session_work_coverage WHERE device_id=?`, coverageDevice).Scan(&coverageRaw); err == nil {
		_ = json.Unmarshal([]byte(coverageRaw), &result.Coverage)
	}
	if deviceID != "" {
		_ = deviceWorkControls(ctx, s.reader(), deviceID, &result)
	}

	if threadID != "" {
		var stopped bool
		err = s.reader().QueryRowContext(ctx, `SELECT stopped FROM session_work_scopes WHERE thread_id = ?`, threadID).Scan(&stopped)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return result, err
		}
		result.Barrier = stopped
		err = scanRows(ctx, s.reader(), `SELECT rowid,payload_json FROM session_work_operations WHERE thread_id = ? ORDER BY rowid DESC LIMIT 30`, func(rows *sql.Rows) error {
			var raw string
			var sequence int64
			if err := rows.Scan(&sequence, &raw); err != nil {
				return err
			}
			var op store.WorkOperation
			if err := json.Unmarshal([]byte(raw), &op); err != nil {
				return err
			}
			op.Sequence = sequence
			if op.Action == "stop_all" || op.Action == "pause_all" {
				n := 0
				for _, item := range result.Items {
					if item.Management == "observed" && item.Native == nil && item.DesiredState != "removed" {
						n++
					}
				}
				op.Unmanaged = max(op.Unmanaged, n)
			}
			op.State = workOperationState(op, result.Items, result.Coverage)
			result.Operations = append(result.Operations, op)
			return nil
		}, threadID)
		// Historical receipts can name targets no longer shown. Query them
		// after closing rows, including on single-connection transactions.
		for i, op := range result.Operations {
			receiptItems := append([]store.SessionWork{}, result.Items...)
			for _, target := range op.Items {
				if slices.ContainsFunc(receiptItems, func(w store.SessionWork) bool { return w.ID == target.ID }) {
					continue
				}
				var raw string
				if readErr := s.reader().QueryRowContext(ctx, `SELECT payload_json FROM session_work WHERE id=?`, target.ID).Scan(&raw); readErr == nil {
					var prior store.SessionWork
					if json.Unmarshal([]byte(raw), &prior) == nil {
						receiptItems = append(receiptItems, prior)
					}
				}
			}
			result.Operations[i].State = workOperationState(op, receiptItems, result.Coverage)
		}
	}
	return result, err
}

func workOperationState(op store.WorkOperation, items []store.SessionWork, coverage map[string]string) string {
	if op.Action == "link" || op.Action == "unlink" {
		return "verified"
	}
	if op.Unmanaged > 0 {
		return "unknown"
	}
	state := "verified"
	if op.Action == "stop_all" || op.Action == "pause_all" {
		observed, err := strconv.ParseInt(coverage["sweepRevision"], 10, 64)
		if err != nil || op.Sequence == 0 || observed < op.Sequence {
			return "pending"
		}
		if coverage["processes"] == "unverified" {
			return "unknown"
		}
		if coverage["hostSchedules"] != "observed" {
			return "unknown"
		}
		desired, targeted := "stopped", func(item store.SessionWork) bool {
			return slices.Contains(item.AllowedActions, "stop") && store.StandaloneSessionWork(item)
		}
		if op.Action == "pause_all" {
			desired, targeted = "paused", func(item store.SessionWork) bool {
				return item.Kind == "schedule" && item.DesiredState != "stopped" && !workObservationBefore(op.CreatedAt, item.CreatedAt)
			}
		}
		for _, item := range items {
			if len(item.RelatedSessionIDs) > 0 || item.Management != "managed" || item.DesiredState == "removed" || confirmedWorkEnded(item) || !targeted(item) {
				continue
			}
			if item.DesiredState != desired {
				return "unknown"
			}
			if item.Observation.Error != "" {
				return "failed"
			}
			if item.Observation.ConfirmedRevision < item.Revision {
				state = "pending"
			} else if item.Observation.Status == "unknown" {
				return "unknown"
			}
		}
	}

	for _, target := range op.Items {
		index := slices.IndexFunc(items, func(w store.SessionWork) bool { return w.ID == target.ID })
		if index < 0 {
			return "unknown"
		}
		w := items[index]
		if w.Revision != target.Revision {
			return "unknown"
		}
		if w.Observation.Error != "" {
			return "failed"
		}
		if w.Observation.ConfirmedRevision < target.Revision {
			state = "pending"
		} else if w.Observation.Status == "unknown" ||
			slices.Contains([]string{"stop", "stop_all", "remove"}, op.Action) && !confirmedWorkEnded(w) ||
			op.Action == "pause" && w.Kind != "schedule" && w.Observation.Status == "running" {
			return "unknown"
		}
	}
	return state
}

func (s *Store) SaveSessionWork(ctx context.Context, item store.SessionWork) (store.SessionWork, error) {
	if item.Kind == "agent" && runtimes.IsKnown(item.Source) {
		item.Management = "observed"
		item.AllowedActions = []string{}
	}
	item.Observation.At = boundedWorkTime(item.Observation.At, time.Now().UTC())

	if saved, settled := s.savedWorkUnchanged(ctx, item); settled {
		return saved, nil
	}
	err := s.withTx(ctx, func(tx *Store) error {
		var raw string
		err := tx.conn().QueryRowContext(ctx, `SELECT payload_json FROM session_work WHERE id = ?`, item.ID).Scan(&raw)
		if err == nil {
			var changed bool
			if item, changed, err = mergeSavedWork(raw, item); err != nil || !changed {
				return err
			}
			return tx.writeWork(ctx, item)
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if err := tx.assertDeviceNotRemoved(ctx, item.DeviceID); err != nil {
			return err
		}
		var stopped bool
		err = tx.conn().QueryRowContext(ctx, `SELECT stopped FROM session_work_scopes WHERE thread_id = ?`, item.ThreadID).Scan(&stopped)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if item.CreatedAt == "" {
			item.CreatedAt = formatTime(time.Now().UTC())
		}
		if stopped && slices.Contains(item.AllowedActions, "stop") {
			item.DesiredState = "stopped"
		} else if item.Kind == "schedule" && item.Management == "managed" && slices.Contains(item.AllowedActions, "pause") {
			var rawPause string
			pauseErr := tx.conn().QueryRowContext(ctx, `SELECT payload_json FROM session_work_operations WHERE thread_id=? AND json_extract(payload_json,'$.action')='pause_all' ORDER BY rowid DESC LIMIT 1`, item.ThreadID).Scan(&rawPause)
			if pauseErr != nil && !errors.Is(pauseErr, sql.ErrNoRows) {
				return pauseErr
			}
			if pauseErr == nil {
				var pause store.WorkOperation
				if err := json.Unmarshal([]byte(rawPause), &pause); err != nil {
					return err
				}
				if !workObservationBefore(pause.CreatedAt, item.CreatedAt) {
					item.DesiredState = "paused"
				}
			}
		}
		if item.DesiredState == "enabled" && slices.Contains(item.AllowedActions, "pause") {
			if e := tx.requireActiveChat(ctx, item.WorkspaceID, item.SessionID); errors.Is(e, store.ErrSessionArchived) {
				item.DesiredState = "paused"
			} else if e != nil {
				return e
			}
		}
		item.Revision = 1
		item.Generation = 1
		confirmNativeWorkHistory(&item, item)
		if item.CreatedAt == "" {
			item.CreatedAt = formatTime(time.Now().UTC())
		}
		item.UpdatedAt = item.CreatedAt
		if item.AllowedActions == nil {
			item.AllowedActions = []string{}
		}
		if err := tx.deleteMisattributedNativeWork(ctx, item); err != nil {
			return err
		}
		return tx.writeWork(ctx, item)
	})
	return item, err
}

// deleteMisattributedNativeWork removes an earlier row for the same native task
// that older projections stored under source="claude" even though native.runtime
// already named this non-Claude runtime.
func (s *Store) deleteMisattributedNativeWork(ctx context.Context, item store.SessionWork) error {
	if item.Native == nil || item.Source == "claude" || !runtimes.IsKnown(item.Source) || item.SessionID == "" || item.SourceID == "" {
		return nil
	}
	sum := sha256.Sum256([]byte(item.SessionID + "\x00claude\x00" + item.SourceID))
	legacyID := "work_" + hex.EncodeToString(sum[:16])
	if legacyID == item.ID {
		return nil
	}
	listedBy, err := s.workListedBy(ctx, legacyID)
	if err != nil {
		return err
	}
	result, err := s.conn().ExecContext(ctx,
		`DELETE FROM session_work WHERE id = ? AND json_extract(payload_json,'$.source') = 'claude' AND json_extract(payload_json,'$.native.runtime') = ?`,
		legacyID, item.Source,
	)
	if err != nil {
		return err
	}
	if deleted, _ := result.RowsAffected(); deleted == 0 {
		return nil
	}
	return s.sessionWorkChanged(ctx, listedBy...)
}

// mergeSavedWork applies a re-reported definition (evidence) to the stored
// row raw and reports whether the result differs from what is stored.
func mergeSavedWork(raw string, evidence store.SessionWork) (store.SessionWork, bool, error) {
	// Decode the stored row over a copy of the evidence: decoding over the
	// evidence itself fills its Native, maps and slices with the stored
	// values, so a re-reported native state (controls, observation) always
	// looked unchanged and was never saved. The device then reported it
	// again every sweep, and each report rewrote the row (DEV-085).
	var item store.SessionWork
	encoded, err := json.Marshal(evidence)
	if err != nil {
		return item, false, err
	}
	if err := json.Unmarshal(encoded, &item); err != nil {
		return item, false, err
	}
	if err := json.Unmarshal([]byte(raw), &item); err != nil {
		return item, false, err
	}
	changed := confirmNativeWorkHistory(&item, evidence)
	// A one-shot native task ends once. The transcript's end replaces what
	// was observed before it was known (running, or unknown once its device
	// no longer saw it), whenever that was observed, and never an end.
	if item.Native != nil && evidence.Native != nil && item.Source == evidence.Source && item.SourceID == evidence.SourceID && (item.Native.SessionID == "" || evidence.Native.SessionID == "" || item.Native.SessionID == evidence.Native.SessionID) && item.Kind != "schedule" && item.Generation == 1 && evidence.Observation.EndedAt != "" && evidence.Observation.Error == "" && !terminalWorkStatus(item.Observation.Status) && slices.Contains([]string{"completed", "failed", "stopped"}, evidence.Observation.Status) {
		item.Observation = evidence.Observation
		item.Observation.ConfirmedRevision = item.Revision
		changed = true
	}
	// The agent alone holds an observed native timer. Once its device reports
	// that the agent no longer lists it, it fires no more, even if it was
	// first reported as recurring.
	if item.Kind == "schedule" && evidence.Kind == "schedule" && item.Management == "observed" && item.Native != nil && evidence.Native != nil && item.Source == evidence.Source && item.SourceID == evidence.SourceID && (item.Native.SessionID == "" || evidence.Native.SessionID == "" || item.Native.SessionID == evidence.Native.SessionID) && item.Spec.Recurring && !evidence.Spec.Recurring && evidence.Observation.EndedAt != "" && terminalWorkStatus(evidence.Observation.Status) {
		item.Spec.Recurring = false
		changed = true
	}
	if evidence.Native != nil && runtimes.IsKnown(evidence.Source) && evidence.Kind == item.Kind {
		// An already adopted historical schedule keeps its executor.
		legacySchedule := item.Kind == "schedule" && item.Native == nil && item.Management == "managed"
		if !legacySchedule && (item.Native == nil || evidence.Native.Version != "unknown") {
			item.Native = evidence.Native
			item.Management = evidence.Management
			item.AllowedActions = evidence.AllowedActions
			changed = true
		}
		// Native subagents are always observational, including old imports.
		if item.Kind == "agent" {
			item.Native = evidence.Native
			item.Management = "observed"
			item.AllowedActions = []string{}
			changed = true
		}
	}
	if !changed {
		return item, false, nil
	}
	merged, err := json.Marshal(item)
	if err != nil {
		return item, false, err
	}
	return item, string(merged) != raw, nil
}

// savedWorkUnchanged settles a save that would change nothing on the read
// pool, so re-importing known work (every read of a session's work does)
// neither takes nor waits for the write lock. A save that would write is
// left to the transaction, which decides again on the current row.
func (s *Store) savedWorkUnchanged(ctx context.Context, item store.SessionWork) (store.SessionWork, bool) {
	if s.exec != nil || s.read == nil {
		return item, false
	}
	var raw string
	if err := s.read.QueryRowContext(ctx, `SELECT payload_json FROM session_work WHERE id = ?`, item.ID).Scan(&raw); err != nil {
		return item, false
	}
	// The merge decodes into its evidence, which shares pointers, slices
	// and maps with item; decide on a copy so the transaction still sees
	// the definition as it was reported.
	encoded, err := json.Marshal(item)
	if err != nil {
		return item, false
	}
	var evidence store.SessionWork
	if err := json.Unmarshal(encoded, &evidence); err != nil {
		return item, false
	}
	saved, changed, err := mergeSavedWork(raw, evidence)
	if err != nil || changed {
		return item, false
	}
	return saved, true
}

// Native tasks are one-shot identities. An explicit terminal event with an end
// timestamp is already evidence of cessation, not an unacknowledged command.
// Only repair transcript imports that have never received a device observation;
// later runs, errors and authoritative observations must not be overwritten.
func confirmNativeWorkHistory(item *store.SessionWork, evidence store.SessionWork) bool {
	if !runtimes.IsKnown(item.Source) || item.Kind == "schedule" ||
		item.Generation != 1 || item.Observation.ConfirmedRevision != 0 || item.Observation.Error != "" ||
		item.Spec.ManualRunAt != "" || item.DesiredState == "paused" ||
		evidence.Source != item.Source || evidence.Kind != item.Kind || evidence.SourceID != item.SourceID || evidence.Observation.Error != "" {
		return false
	}
	if item.Spec.NativeSessionID != "" && evidence.Spec.NativeSessionID != "" && item.Spec.NativeSessionID != evidence.Spec.NativeSessionID {
		return false
	}
	if _, err := time.Parse(time.RFC3339Nano, evidence.Observation.EndedAt); err != nil {
		return false
	}
	if !slices.Contains([]string{"completed", "failed", "stopped"}, evidence.Observation.Status) {
		return false
	}
	item.Observation = evidence.Observation
	item.Observation.ConfirmedRevision = item.Revision
	return true
}

// A Claude process's background commands and subagents end with it, and a
// session starts another native session only once none of its processes runs
// such work (acquireClaudeRuntime, closeOtherClaudeWriters in the Worker).
// So a task of an earlier native session that its device can no longer see
// (unknown) has ended, and no later observation will say so (CHAT-6).
func supersededNativeWorkCandidate(item store.SessionWork) bool {
	return runtimes.IsKnown(item.Source) && (item.Kind == "process" || item.Kind == "agent") &&
		item.Management == "observed" && item.DesiredState != "removed" &&
		item.Observation.Status == "unknown" && item.Observation.Error == "" &&
		nativeWorkSessionID(item) != ""
}

func nativeWorkSessionID(item store.SessionWork) string {
	if item.Native != nil && item.Native.SessionID != "" {
		return item.Native.SessionID
	}
	return item.Spec.NativeSessionID
}

// endSupersededNativeWork records such a task as stopped when it was found
// ended: the moment of its end is not known.
func endSupersededNativeWork(item *store.SessionWork, currentNativeSessionID string, now time.Time) bool {
	if !supersededNativeWorkCandidate(*item) || currentNativeSessionID == "" || nativeWorkSessionID(*item) == currentNativeSessionID {
		return false
	}
	at := formatTime(now)
	item.Observation = store.WorkObservation{Status: "stopped", At: at, StartedAt: item.Observation.StartedAt, EndedAt: at, ConfirmedRevision: item.Revision}
	return true
}

func sessionNativeID(ctx context.Context, q dbExecutor, sessionID string) (string, error) {
	var native string
	err := q.QueryRowContext(ctx, `SELECT COALESCE(json_extract(payload_json,'$.nativeSessionId'),'') FROM agent_sessions WHERE id=?`, sessionID).Scan(&native)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return native, err
}

// endSupersededSessionWork decides again on the current row and session.
func (s *Store) endSupersededSessionWork(ctx context.Context, id string) (store.SessionWork, error) {
	var item store.SessionWork
	err := s.withTx(ctx, func(tx *Store) error {
		var raw string
		if err := tx.conn().QueryRowContext(ctx, `SELECT payload_json FROM session_work WHERE id = ?`, id).Scan(&raw); err != nil {
			return err
		}
		if err := json.Unmarshal([]byte(raw), &item); err != nil {
			return err
		}
		native, err := sessionNativeID(ctx, tx.conn(), item.SessionID)
		if err != nil || !endSupersededNativeWork(&item, native, time.Now().UTC()) {
			return err
		}
		return tx.writeWork(ctx, item)
	})
	return item, err
}

func confirmedWorkEnded(item store.SessionWork) bool {
	if item.Kind == "schedule" && item.DesiredState == "enabled" && item.Spec.Recurring {
		expires, err := time.Parse(time.RFC3339Nano, item.Spec.ExpiresAt)
		if err != nil || expires.After(time.Now()) {
			return false
		}
	}
	return item.Observation.ConfirmedRevision >= item.Revision && item.Observation.Error == "" &&
		slices.Contains([]string{"completed", "failed", "stopped"}, item.Observation.Status) &&
		(item.Kind != "schedule" || item.DesiredState != "paused")
}

// writeWork stores item: every write of session work passes here, so the
// sessions whose list showed it before or shows it now are told here.
func (s *Store) writeWork(ctx context.Context, item store.SessionWork) error {
	raw, err := json.Marshal(item)
	if err != nil {
		return err
	}
	listedBy, err := s.workListedBy(ctx, item.ID)
	if err != nil {
		return err
	}
	_, err = s.conn().ExecContext(ctx, `INSERT INTO session_work(id,thread_id,session_id,device_id,payload_json) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET payload_json=excluded.payload_json`, item.ID, item.ThreadID, item.SessionID, item.DeviceID, string(raw))
	if err != nil {
		return err
	}
	return s.sessionWorkChanged(ctx, append(append(listedBy, item.ThreadID, item.SessionID), item.RelatedSessionIDs...)...)
}

func (s *Store) ObserveSessionWork(ctx context.Context, id string, observation store.WorkObservation) error {
	observation.At = boundedWorkTime(observation.At, time.Now().UTC())
	// Settle an observation that changes nothing (a stale or repeated
	// report) on the read pool, without the write lock.
	if s.exec == nil && s.read != nil {
		var raw string
		if err := s.read.QueryRowContext(ctx, `SELECT payload_json FROM session_work WHERE id = ?`, id).Scan(&raw); err == nil {
			if _, write, err := applyWorkObservation(raw, observation); err != nil || !write {
				return err
			}
		}
	}
	return s.withTx(ctx, func(tx *Store) error {
		var raw string
		if err := tx.conn().QueryRowContext(ctx, `SELECT payload_json FROM session_work WHERE id = ?`, id).Scan(&raw); err != nil {
			return err
		}
		w, write, err := applyWorkObservation(raw, observation)
		if err != nil || !write {
			return err
		}
		return tx.writeWork(ctx, w)
	})
}

// applyWorkObservation applies a device's observation to the stored row raw
// and reports whether the row must be written.
func applyWorkObservation(raw string, observation store.WorkObservation) (store.SessionWork, bool, error) {
	var w store.SessionWork
	if err := json.Unmarshal([]byte(raw), &w); err != nil {
		return w, false, err
	}
	if observation.ConfirmedRevision > w.Revision {
		return w, false, errors.New("observation names a future control revision")
	}
	if w.Kind == "schedule" && w.Observation.RunID != "" && observation.RunID == "" &&
		slices.Contains([]string{"running", "unknown"}, w.Observation.Status) {
		return w, false, nil // A pre-claim snapshot cannot erase the current run identity.
	}
	if w.Kind == "schedule" && w.Observation.RunID != "" && observation.RunID != "" {
		if w.Observation.RunID != observation.RunID {
			return w, false, nil // A late result belongs to an older execution.
		}
		if slices.Contains([]string{"completed", "failed", "stopped"}, w.Observation.Status) &&
			observation.Status == "running" {
			// A fast completion can precede delivery acknowledgement, which
			// may advance confirmation but must never revive that execution.
			if observation.ConfirmedRevision > w.Observation.ConfirmedRevision {
				w.Observation.ConfirmedRevision = observation.ConfirmedRevision
				return w, true, nil
			}
			return w, false, nil
		}
	}
	// A one-shot task that has reached a terminal state cannot become live
	// merely because a later reconciliation could no longer inspect it.
	if terminalWorkStatus(w.Observation.Status) && observation.Status == "unknown" {
		if observation.Error != "" &&
			observation.ConfirmedRevision >= w.Observation.ConfirmedRevision &&
			!workObservationBefore(observation.At, w.Observation.At) {
			w.Observation.At = observation.At
			w.Observation.ConfirmedRevision = observation.ConfirmedRevision
			w.Observation.Error = observation.Error
			return w, true, nil
		}
		return w, false, nil
	}
	if w.Source == "process" {
		// A verified exit is final; a later unverifiable read cannot revive it.
		if w.Observation.Error == "" && slices.Contains([]string{"completed", "stopped"}, w.Observation.Status) &&
			!slices.Contains([]string{"completed", "stopped"}, observation.Status) {
			return w, false, nil
		}
	}
	if observation.ConfirmedRevision < w.Observation.ConfirmedRevision || workObservationBefore(observation.At, w.Observation.At) {
		return w, false, nil
	}
	// A report that differs from what is stored only in when it was made
	// is not written: every write is a change devices read (DEV-085). The
	// observed time is refreshed at most every workObservationRefresh.
	if workObservationSame(w.Observation, observation) {
		previous, pe := time.Parse(time.RFC3339Nano, w.Observation.At)
		current, ce := time.Parse(time.RFC3339Nano, observation.At)
		if pe == nil && ce == nil && current.Sub(previous) < workObservationRefresh {
			return w, false, nil
		}
	}
	w.Observation = observation
	// A repeated report of what is stored needs no write.
	updated, err := json.Marshal(w)
	if err != nil {
		return w, false, err
	}
	return w, string(updated) != raw, nil
}

// workObservationRefresh is how often an unchanged observation's time is
// written; a running device reports a running item again every 10 minutes.
const workObservationRefresh = 10 * time.Minute

// workObservationSame reports whether two observations differ only in At.
func workObservationSame(a, b store.WorkObservation) bool {
	a.At, b.At = "", ""
	x, xe := json.Marshal(a)
	y, ye := json.Marshal(b)
	return xe == nil && ye == nil && string(x) == string(y)
}

func workObservationBefore(a, b string) bool {
	x, xe := time.Parse(time.RFC3339Nano, a)
	y, ye := time.Parse(time.RFC3339Nano, b)
	return xe == nil && ye == nil && x.Before(y)
}

func terminalWorkStatus(status string) bool {
	return status == "completed" || status == "failed" || status == "stopped"
}

func boundedWorkTime(value string, now time.Time) string {
	at, err := time.Parse(time.RFC3339Nano, value)
	if err != nil {
		return value
	}
	if at.After(now) {
		at = now
	}
	return at.UTC().Format(time.RFC3339Nano)
}

func (s *Store) ControlSessionWork(ctx context.Context, threadID, sessionID string, input store.WorkControlInput) (store.WorkOperation, error) {
	op := store.WorkOperation{ID: "wop_" + workKey(threadID, input.IdempotencyKey), SessionID: sessionID, Action: input.Action, State: "pending", CreatedAt: formatTime(time.Now().UTC()), Items: []store.WorkOperationItem{}}
	request, _ := json.Marshal(input)
	err := s.withTx(ctx, func(tx *Store) error {
		var prior, raw string
		err := tx.conn().QueryRowContext(ctx, `SELECT request_json,payload_json FROM session_work_operations WHERE id=?`, op.ID).Scan(&prior, &raw)
		if err == nil {
			if prior != string(request) {
				return errors.New("idempotency key already used for another operation")
			}
			return json.Unmarshal([]byte(raw), &op)
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		listed, err := tx.ListSessionWork(ctx, threadID, "")
		if err != nil {
			return err
		}
		all := input.Action == "stop_all" || input.Action == "pause_all"
		if input.Action == "stop_all" {
			if _, err = tx.conn().ExecContext(ctx, `INSERT INTO session_work_scopes(thread_id,stopped) VALUES(?,1) ON CONFLICT(thread_id) DO UPDATE SET stopped=1`, threadID); err != nil {
				return err
			}
		}
		found := false
		for _, item := range listed.Items {
			if !all && item.ID != input.ID {
				continue
			}
			// Shared services have a global lifecycle. A conversation bulk
			// action never stops work used from another conversation.
			if all && len(item.RelatedSessionIDs) > 0 {
				continue
			}
			if input.Action == "pause_all" && item.Kind != "schedule" {
				continue
			}
			if item.DesiredState == "removed" {
				continue
			}
			if all && !store.StandaloneSessionWork(item) {
				continue
			}
			if all && item.Management == "managed" && confirmedWorkEnded(item) {
				continue
			}
			if input.Action == "pause_all" && item.DesiredState != "enabled" {
				continue
			}
			if all && item.Management == "observed" {
				if item.Native != nil {
					continue
				}
				op.Unmanaged++
				continue
			}
			if input.Action == "stop_all" && !slices.Contains(item.AllowedActions, "stop") {
				continue
			}
			if input.Action == "pause_all" && !slices.Contains(item.AllowedActions, "pause") {
				op.Unmanaged++
				continue
			}
			found = true
			if !all && input.ExpectedRevision != item.Revision {
				return errors.New("work revision changed; refresh before controlling")
			}
			if !store.StandaloneSessionWork(item) && (input.Action != "remove" || !confirmedWorkEnded(item)) {
				if all {
					continue
				}
				return errors.New("external process is not a verified standalone background task")
			}
			exitedIdentity := confirmedWorkEnded(item) && (item.Source == "process" ||
				(runtimes.IsKnown(item.Source) && item.Kind != "schedule" && item.Generation == 1 && item.Observation.EndedAt != ""))
			action := input.Action
			if action == "stop_all" {
				action = "stop"
			}
			if action == "pause_all" {
				action = "pause"
			}
			if !all && item.Source == "foundry" && item.Kind == "process" && input.ExpectedReferenceRevision != item.ReferenceRevision {
				return errors.New("service associations changed; refresh the impact scope before controlling")
			}
			if action == "link" || action == "unlink" {
				if item.Source != "foundry" || item.Kind != "process" || input.RelatedSessionID == "" || input.RelatedSessionID == item.SessionID {
					return errors.New("only durable services can link another session")
				}
				if action == "link" && !slices.Contains(item.RelatedSessionIDs, input.RelatedSessionID) {
					item.ReferenceRevision++
					item.RelatedSessionIDs = append(item.RelatedSessionIDs, input.RelatedSessionID)
					slices.Sort(item.RelatedSessionIDs)
				}
				if action == "unlink" && slices.Contains(item.RelatedSessionIDs, input.RelatedSessionID) {
					item.ReferenceRevision++
					item.RelatedSessionIDs = slices.DeleteFunc(item.RelatedSessionIDs, func(id string) bool { return id == input.RelatedSessionID })
				}
				item.UpdatedAt = op.CreatedAt
				if err := tx.writeWork(ctx, item); err != nil {
					return err
				}
				op.Items = append(op.Items, store.WorkOperationItem{ID: item.ID, Revision: item.Revision})
				continue
			}
			if !all && !slices.Contains(item.AllowedActions, action) {
				return errors.New("this work source does not support that action")
			}
			if action == "run" || action == "resume" || action == "adopt" {
				if action != "adopt" {
					if err := tx.requireActiveChat(ctx, item.WorkspaceID, item.SessionID); err != nil {
						return err
					}
				}
				if err := tx.assertDeviceNotRemoved(ctx, item.DeviceID); err != nil {
					return err
				}
			}
			// Bulk stop records intent even if a source is currently unreachable.
			switch action {
			case "pause":
				item.DesiredState = "paused"
			case "resume":
				item.DesiredState = "enabled"
				item.Generation++
			case "stop":
				item.DesiredState = "stopped"
			case "remove":
				item.DesiredState = "removed"
			case "run":
				item.Generation++
				item.Spec.ManualRunAt = op.CreatedAt
			case "adopt":
				item.Management = "managed"
				item.DesiredState = "paused"
				item.AllowedActions = []string{"pause", "resume", "stop", "remove"}
				if item.Source == "launchd" {
					item.DesiredState = "stopped"
					item.AllowedActions = []string{"resume", "stop", "remove"}
				}
			default:
				return errors.New("unsupported work action")
			}
			if action != "run" {
				item.Spec.ManualRunAt = ""
			}
			// A turn never cancels itself: a schedule's run that stops or
			// removes its own schedule ends on its own, and only then is the
			// control confirmed. Anyone else's stop cancels the run.
			item.FinishRunID = ""
			if (action == "stop" || action == "remove") && item.Kind == "schedule" &&
				item.Observation.Status == "running" && item.Observation.RunID != "" &&
				input.RequestedBySessionID != "" && item.Observation.ExecutionSessionID == input.RequestedBySessionID {
				item.FinishRunID = item.Observation.RunID
			}
			item.Revision++
			if exitedIdentity && (action == "stop" || action == "remove") {
				item.Observation.ConfirmedRevision = item.Revision
			}
			item.UpdatedAt = op.CreatedAt
			item.Observation.Error = ""
			if action == "run" {
				item.Observation.NextFireAt = op.CreatedAt
			}
			if err := tx.writeWork(ctx, item); err != nil {
				return err
			}
			op.Items = append(op.Items, store.WorkOperationItem{ID: item.ID, Revision: item.Revision})
		}
		if !all && !found {
			return store.ErrNotFound
		}
		rawBytes, _ := json.Marshal(op)
		result, err := tx.conn().ExecContext(ctx, `INSERT INTO session_work_operations(id,thread_id,request_json,payload_json) VALUES(?,?,?,?)`, op.ID, threadID, string(request), string(rawBytes))
		if err != nil {
			return err
		}
		op.Sequence, err = result.LastInsertId()
		if err != nil {
			return err
		}
		rawBytes, _ = json.Marshal(op)
		if _, err = tx.conn().ExecContext(ctx, `UPDATE session_work_operations SET payload_json=? WHERE id=?`, string(rawBytes), op.ID); err != nil {
			return err
		}
		// The thread's list shows its operations and whether it stopped.
		return tx.sessionWorkChanged(ctx, threadID)
	})
	return op, err
}

func (s *Store) ClaimWorkRun(ctx context.Context, id string, generation int64, scheduledAt string) (store.WorkRun, bool, error) {
	instant, err := time.Parse(time.RFC3339Nano, scheduledAt)
	if err != nil {
		return store.WorkRun{}, false, errors.New("invalid scheduled instant")
	}
	scheduledAt = instant.UTC().Format(time.RFC3339Nano)
	run := store.WorkRun{ID: "wrun_" + workKey(id, fmt.Sprint(generation), scheduledAt), WorkID: id, Generation: generation, ScheduledAt: scheduledAt, StartedAt: formatTime(time.Now().UTC()), Status: "unknown"}
	claimed := false
	err = s.withTx(ctx, func(tx *Store) error {
		var raw string
		if err := tx.conn().QueryRowContext(ctx, `SELECT payload_json FROM session_work WHERE id=?`, id).Scan(&raw); err != nil {
			return err
		}
		var w store.SessionWork
		if err := json.Unmarshal([]byte(raw), &w); err != nil {
			return err
		}
		if err := tx.assertDeviceNotRemoved(ctx, w.DeviceID); err != nil {
			return err
		}
		if w.Native != nil || w.Management != "managed" || w.Kind != "schedule" {
			return errors.New("native schedules are observed, not executed by Foundry")
		}
		var existing string
		if priorErr := tx.conn().QueryRowContext(ctx, `SELECT payload_json FROM session_work_runs WHERE id=?`, run.ID).Scan(&existing); priorErr == nil {
			return json.Unmarshal([]byte(existing), &run)
		} else if !errors.Is(priorErr, sql.ErrNoRows) {
			return priorErr
		}
		// Keep idempotency with pre-normalization workers using .000Z or an
		// offset spelling of the same instant. Compare parsed instants exactly.
		candidates, err := listJSON[store.WorkRun](ctx, tx.conn(), `SELECT payload_json FROM session_work_runs WHERE work_id=? AND json_extract(payload_json,'$.generation')=? AND julianday(json_extract(payload_json,'$.scheduledAt'))=julianday(?)`, id, generation, scheduledAt)
		if err != nil {
			return err
		}
		for _, prior := range candidates {
			at, parseErr := time.Parse(time.RFC3339Nano, prior.ScheduledAt)
			if parseErr == nil && at.Equal(instant) {
				run = prior
				return nil
			}
		}
		if err := tx.requireActiveChat(ctx, w.WorkspaceID, w.SessionID); err != nil {
			return err
		}
		manualAt, manualErr := time.Parse(time.RFC3339Nano, w.Spec.ManualRunAt)
		manual := manualErr == nil && manualAt.Equal(instant)
		if w.Generation != generation || (w.DesiredState != "enabled" && !(manual && (w.DesiredState == "paused" || w.DesiredState == "stopped"))) {
			return errors.New("work is not enabled at this generation")
		}
		if w.Observation.Status == "running" || (w.Observation.RunID != "" && w.Observation.EndedAt == "" && w.Observation.Status == "unknown") {
			return errors.New("work is already running")
		}
		run.InputID = store.WorkRunInputID(w.SessionID, run.ID)
		encoded, _ := json.Marshal(run)
		result, err := tx.conn().ExecContext(ctx, `INSERT OR IGNORE INTO session_work_runs(id,work_id,payload_json) VALUES(?,?,?)`, run.ID, id, string(encoded))
		if err != nil {
			return err
		}
		n, _ := result.RowsAffected()
		claimed = n > 0
		if claimed {
			w.Observation = store.WorkObservation{Status: "unknown", At: run.StartedAt, RunID: run.ID, StartedAt: run.StartedAt, ConfirmedRevision: w.Observation.ConfirmedRevision} // Claiming is not delivery acknowledgement.
			return tx.writeWork(ctx, w)
		}
		return nil
	})
	return run, claimed, err
}

// SaveWorkCoverage stores the device's coverage report. The sessions
// showing its work are told when what their lists show of it changed:
// anything but when it was observed, or whether that confirms the scheduler
// (a heartbeat after a stale one). The heartbeat ageing past
// store.WorkSchedulerHeartbeat writes nothing; the server tells of that.
func (s *Store) SaveWorkCoverage(ctx context.Context, deviceID string, coverage map[string]string) error {
	raw, err := json.Marshal(coverage)
	if err != nil {
		return err
	}
	return s.withTx(ctx, func(tx *Store) error {
		var before string
		err := tx.conn().QueryRowContext(ctx, `SELECT payload_json FROM session_work_coverage WHERE device_id=?`, deviceID).Scan(&before)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if _, err = tx.conn().ExecContext(ctx, `INSERT INTO session_work_coverage(device_id,payload_json) VALUES(?,?) ON CONFLICT(device_id) DO UPDATE SET payload_json=excluded.payload_json`, deviceID, string(raw)); err != nil {
			return err
		}
		previous := map[string]string{}
		// A stored report that does not decode showed as none.
		_ = json.Unmarshal([]byte(before), &previous)
		if workCoverageShownAlike(previous, coverage, time.Now().UTC()) {
			return nil
		}
		return tx.deviceWorkChanged(ctx, deviceID)
	})
}

// workCoverageShownAlike: a work list shows the two coverage reports
// alike at now. When one was observed shows only as the scheduler's state.
func workCoverageShownAlike(before, after map[string]string, now time.Time) bool {
	if store.WorkSchedulerState(before["observedAt"], now) != store.WorkSchedulerState(after["observedAt"], now) {
		return false
	}
	shown := func(coverage map[string]string) map[string]string {
		shown := maps.Clone(coverage)
		delete(shown, "observedAt")
		return shown
	}
	return maps.Equal(shown(before), shown(after))
}

// sessionWorkKindSQL is the work's kind. It must match the
// session_work_device_kind index text (deferredMigrations) for SQLite to
// use it.
const sessionWorkKindSQL = `json_extract(payload_json,'$.kind')`

// sessionsShowingDeviceWorkSQL: the device's sessions that list a schedule
// or an agent of it (their list reads the coverage of their own device).
// SaveWorkCoverage runs it while holding the writer: both branches must stay
// lookups in session_work_device_kind, not a walk over the device's rows.
const sessionsShowingDeviceWorkSQL = `SELECT workspace_id, id FROM agent_sessions WHERE device_id = ?1 AND id IN (
 SELECT thread_id FROM session_work WHERE device_id = ?1 AND ` + sessionWorkKindSQL + ` IN ('schedule','agent')
 UNION SELECT session_id FROM session_work WHERE device_id = ?1 AND ` + sessionWorkKindSQL + ` IN ('schedule','agent'))
 ORDER BY id`

func (s *Store) SessionsShowingDeviceWork(ctx context.Context, deviceID string) ([]store.WorkSessionReference, error) {
	return sessionsShowingDeviceWork(ctx, s.reader(), deviceID)
}

func sessionsShowingDeviceWork(ctx context.Context, db dbExecutor, deviceID string) ([]store.WorkSessionReference, error) {
	sessions := []store.WorkSessionReference{}
	err := scanRows(ctx, db, sessionsShowingDeviceWorkSQL, func(rows *sql.Rows) error {
		var session store.WorkSessionReference
		if err := rows.Scan(&session.WorkspaceID, &session.ID); err != nil {
			return err
		}
		sessions = append(sessions, session)
		return nil
	}, deviceID)
	return sessions, err
}
func (s *Store) FinishWorkRun(ctx context.Context, run store.WorkRun) error {
	return s.withTx(ctx, func(tx *Store) error {
		var raw string
		if err := tx.conn().QueryRowContext(ctx, `SELECT payload_json FROM session_work_runs WHERE id=?`, run.ID).Scan(&raw); err != nil {
			return err
		}
		var saved store.WorkRun
		if err := json.Unmarshal([]byte(raw), &saved); err != nil {
			return err
		}
		if (run.WorkID != "" && run.WorkID != saved.WorkID) || (run.Generation != 0 && run.Generation != saved.Generation) {
			return errors.New("run identity changed")
		}
		if saved.EndedAt != "" {
			return nil
		}
		if run.ExecutionSessionID != "" {
			saved.ExecutionSessionID = run.ExecutionSessionID
		}
		saved.Status, saved.Error, saved.EndedAt = run.Status, run.Error, run.EndedAt
		if saved.EndedAt != "" {
			var workRaw string
			if err := tx.conn().QueryRowContext(ctx, `SELECT payload_json FROM session_work WHERE id=?`, saved.WorkID).Scan(&workRaw); err != nil {
				return err
			}
			var item store.SessionWork
			if err := json.Unmarshal([]byte(workRaw), &item); err != nil {
				return err
			}
			manualAt, me := time.Parse(time.RFC3339Nano, item.Spec.ManualRunAt)
			slot, se := time.Parse(time.RFC3339Nano, saved.ScheduledAt)
			if item.Generation == saved.Generation && me == nil && se == nil && manualAt.Equal(slot) {
				item.Spec.ManualRunAt = ""
				if err := tx.writeWork(ctx, item); err != nil {
					return err
				}
			}
		}
		encoded, err := json.Marshal(saved)
		if err != nil {
			return err
		}
		_, err = tx.conn().ExecContext(ctx, `UPDATE session_work_runs SET payload_json=? WHERE id=?`, string(encoded), saved.ID)
		return err
	})
}
func (s *Store) GetWorkRun(ctx context.Context, workID, runID string) (store.WorkRun, bool, error) {
	run, err := getJSON[store.WorkRun](ctx, s.reader(), `SELECT payload_json FROM session_work_runs WHERE id=? AND work_id=?`, runID, workID)
	if errors.Is(err, store.ErrNotFound) {
		return store.WorkRun{}, false, nil
	}
	return run, err == nil, err
}

func (s *Store) ListWorkRuns(ctx context.Context, id string) ([]store.WorkRun, error) {
	result := []store.WorkRun{}
	err := scanRows(ctx, s.conn(), `SELECT payload_json FROM session_work_runs WHERE work_id=? ORDER BY rowid DESC LIMIT 100`, func(rows *sql.Rows) error {
		var raw string
		if err := rows.Scan(&raw); err != nil {
			return err
		}
		var run store.WorkRun
		if err := json.Unmarshal([]byte(raw), &run); err != nil {
			return err
		}
		result = append(result, run)
		return nil
	}, id)
	return result, err
}

func (s *Store) WorkRunInputSession(ctx context.Context, inputID string) (string, error) {
	var id string
	err := s.conn().QueryRowContext(ctx, `SELECT session_id FROM agent_session_events WHERE id=?`, store.SessionInputEventID(inputID)).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return "", store.ErrNotFound
	}
	return id, err
}

// Durable services belong to a workspace. Session IDs retain creation audit and
// execution compatibility; active or linked sessions are not required to manage one.
func (s *Store) ListWorkspaceServices(ctx context.Context, workspaceID string) ([]store.SessionWork, error) {
	return listJSON[store.SessionWork](ctx, s.conn(), `SELECT payload_json FROM session_work WHERE json_extract(payload_json,'$.workspaceId')=? AND json_extract(payload_json,'$.kind')='process' AND json_extract(payload_json,'$.source')='foundry' ORDER BY id`, workspaceID)
}
