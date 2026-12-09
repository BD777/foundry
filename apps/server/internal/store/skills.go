package store

import "context"

// DeviceSkillRoot is one scan root configured for a device. Roots the server
// supplies as defaults are reported with IsDefault=true and have no row.
type DeviceSkillRoot struct {
	DeviceID  string `json:"deviceId"`
	Path      string `json:"path"`
	IsDefault bool   `json:"isDefault"`
}

const (
	SkillDependencyRequired SkillDependencyStrength = "required"
	SkillDependencyRelated  SkillDependencyStrength = "related"
)

// WorkspaceSkillBinding is one selected catalog entry for a workspace.
type WorkspaceSkillBinding struct {
	WorkspaceID string `json:"workspaceId"`
	SkillID     string `json:"skillId"`
	// PinnedRevision holds the workspace at one revision; 0 follows the latest.
	PinnedRevision int `json:"pinnedRevision,omitempty"`
}

// SetDeviceSkillRootsInput replaces the custom scan roots for one device.
type SetDeviceSkillRootsInput struct {
	DeviceID string   `json:"deviceId"`
	Paths    []string `json:"paths"`
}

// ReplaceDeviceSkillsInput stores one scan snapshot for one device.
type ReplaceDeviceSkillsInput struct {
	DeviceID string        `json:"deviceId"`
	Skills   []DeviceSkill `json:"skills"`
}

// PromoteSkillInput lifts one device-local skill into the server catalog.
type PromoteSkillInput struct {
	DraftID           string                     `json:"draftId,omitempty"`
	SourceWorkspaceID string                     `json:"sourceWorkspaceId,omitempty"`
	ExpectedRevision  *int                       `json:"expectedRevision,omitempty"`
	WorkspaceID       string                     `json:"workspaceId,omitempty"`
	MergedLatest      bool                       `json:"mergedLatest,omitempty"`
	IncludeAllRelated bool                       `json:"includeAllRelated,omitempty"`
	TargetSkillID     string                     `json:"-"`
	ForceNew          bool                       `json:"-"`
	Resolutions       []SkillPromotionResolution `json:"resolutions,omitempty"`
	PlanDigest        string                     `json:"planDigest,omitempty"`
	IncludeRelated    []string                   `json:"includeRelated,omitempty"`
	DeviceID          string                     `json:"deviceId"`
	Root              string                     `json:"root"`
	DirName           string                     `json:"dirName"`
}

// SetWorkspaceSkillsInput replaces the workspace's whole selection.
type SetWorkspaceSkillsInput struct {
	WorkspaceID string   `json:"workspaceId"`
	SkillIDs    []string `json:"skillIds"`
	// OffSkillIDs, when sent, replaces the skills the workspace turns off
	// although its owner's defaults or its bundles give them.
	OffSkillIDs *[]string `json:"offSkillIds,omitempty"`
}

// SkillPackage is one immutable promoted revision's zip payload.
type SkillPackage struct {
	SkillID   string
	Revision  int
	Content   []byte
	Checksum  string
	ByteSize  int64
	FileCount int
}

// BuiltinSkill is a skill Foundry itself gives an agent runtime, beside the
// skills the agent ships and the ones a workspace selects.
type BuiltinSkill struct {
	Runtime     string `json:"runtime"`
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
	Source      string `json:"source"`
}

// FoundrySkillDetail is what the built-in foundry skill gives agents, for
// people: the Foundry tools with what each does, its limits and the session
// roles that get it, the guidance its SKILL.md gives, and that SKILL.md.
type FoundrySkillDetail struct {
	Name        string                  `json:"name"`
	Description string                  `json:"description,omitempty"`
	Source      string                  `json:"source"`
	Revisions   []BuiltinSkillRevision  `json:"revisions"`
	Tools       []FoundryToolCapability `json:"tools"`
	Guidance    []SkillGuidanceSection  `json:"guidance"`
	// Manifest is the SKILL.md agents read.
	Manifest string `json:"manifest"`
}

// BuiltinSkillRevision is the revision of a built-in skill an agent runtime gets.
type BuiltinSkillRevision struct {
	Runtime  string `json:"runtime"`
	Revision int    `json:"revision"`
}

// FoundryToolCapability is one Foundry MCP tool. Roles name the sessions
// that get it: "session" (a chat, the sessions agents start, people at a
// shell), "issue_execution", "issue_clarification" and "verifier".
type FoundryToolCapability struct {
	Name     string   `json:"name"`
	Summary  string   `json:"summary"`
	Limits   []string `json:"limits"`
	ReadOnly bool     `json:"readOnly"`
	Roles    []string `json:"roles"`
}

// SkillGuidanceSection is one section of a SKILL.md as points, one line each.
type SkillGuidanceSection struct {
	Heading string   `json:"heading"`
	Points  []string `json:"points"`
}

// SkillPromotionPlan is reviewed before publishing the complete required closure.
type SkillPromotionPlan struct {
	Digest   string            `json:"digest"`
	Skills   []DeviceSkill     `json:"skills"`
	Problems []string          `json:"problems"`
	Related  []SkillDependency `json:"related"`
}

type SkillPromotionPackage struct {
	LibraryDependency bool
	DraftWorkspaceID  string
	Resolution        SkillPromotionResolution
	Source            DeviceSkill
	Content           []byte
	FileCount         int
}

type SkillRevisionIndex struct {
	SourceDigest string          `json:"sourceDigest"`
	Files        []SkillFileInfo `json:"files"`
}

type SkillFileChange struct {
	Path   string         `json:"path"`
	Kind   string         `json:"kind"`
	Before *SkillFileInfo `json:"before,omitempty"`
	After  *SkillFileInfo `json:"after,omitempty"`
}

type SkillComparison struct {
	Files     []SkillFileChange `json:"files"`
	Unchanged int               `json:"unchanged"`
	Revision  int               `json:"revision"`
}

type SkillFileComparison struct {
	Before      string `json:"before"`
	After       string `json:"after"`
	Unavailable string `json:"unavailable,omitempty"`
}

type SkillPromotionResolution struct {
	Root             string `json:"root"`
	DirName          string `json:"dirName"`
	Action           string `json:"action"`
	TargetSkillID    string `json:"targetSkillId,omitempty"`
	ExpectedRevision int    `json:"expectedRevision,omitempty"`
	Name             string `json:"name,omitempty"`
}

type SkillComparisonInput struct {
	DraftID           string `json:"draftId,omitempty"`
	SourceWorkspaceID string `json:"sourceWorkspaceId,omitempty"`
	DeviceID          string `json:"deviceId"`
	Root              string `json:"root"`
	DirName           string `json:"dirName"`
	SkillID           string `json:"skillId"`
	Revision          int    `json:"revision"`
	SourceDigest      string `json:"sourceDigest"`
	Path              string `json:"path,omitempty"`
	Side              string `json:"side,omitempty"`
}

// ComposerSkillInputs are the stored inputs to the shared workspace skill
// precedence rules. These references carry only identity for discovery.
type ComposerSkillInputs struct {
	Selected, Bundled, Default, DefaultBundled []SessionSkillRef
	Excluded                                   []string
	Drafts                                     WorkspaceDraftSkills
}

type ComposerSkillStore interface {
	ComposerSkillRepositories(ctx context.Context) ([]SkillRepository, error)
	RecentAccountSessions(ctx context.Context, workspaceID string) ([]AgentSession, error)
	ComposerSkillMetadata(ctx context.Context) ([]PromotedSkill, error)
	DeviceSkillNames(ctx context.Context, deviceID string) ([]DeviceSkill, error)
	ComposerWorkspaces(ctx context.Context) ([]WorkspaceProjection, error)
	ComposerDeviceLabels(ctx context.Context) (map[string]string, error)
	ComposerSkillInputs(ctx context.Context, workspaceIDs []string) (map[string]ComposerSkillInputs, error)
	// ComposerCatalogCopy returns key's stored catalog, or ErrNotFound.
	ComposerCatalogCopy(ctx context.Context, key ComposerCatalogKey) (ComposerCatalogCopy, error)
	PutComposerCatalogCopy(ctx context.Context, stored ComposerCatalogCopy) error
	DeleteComposerCatalogCopies(ctx context.Context) error
}

// ComposerCatalogKey names one Assistant view of the composer catalog: its
// home, or an item's (Item) with the item's home workspace.
type ComposerCatalogKey struct {
	UserID, AssistantID, ItemHome string
	Item                          bool
}

// ComposerCatalogCopy is the last composer catalog response built for a
// view. Scope is the fingerprint of the access it was built for: a reader
// serves the copy only to the same live scope.
type ComposerCatalogCopy struct {
	Key         ComposerCatalogKey
	Scope, ETag string
	Body        []byte
}
