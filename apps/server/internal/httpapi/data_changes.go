package httpapi

import (
	"runtime"
	"sort"
	"strings"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/browserevent"
	"github.com/foundry-dev/foundry/apps/server/internal/eventstream"
)

var foundryDataChangedEvent = browserevent.Define[browserevent.FoundryDataChangedPayload](browserevent.FoundryDataChanged, eventstream.Options{})

// foundryDataChangeInterval is the most often foundry_data_changed goes out
// for one workspace (or globally): the first change of a burst is announced
// at once and the rest once at the end of the interval, with every field
// they touched, so the last change is never left unannounced.
var foundryDataChangeInterval = time.Second

// dataChanges announces writes to what GET /api/foundry-data serves that
// no other event carries (foundry_data_changed): clients read the named
// fields again. Cached snapshots are out of date at once; the announcements
// of one workspace (or of every workspace's view) are throttled.
type dataChanges struct {
	stream          snapshotStream
	composerCatalog *composerCatalogCache
	// bundles is the hub's cache of bundle reads, dropped when the skill
	// library changes.
	bundles  *bundleReads
	throttle *eventstream.Throttle[dataAudience, changedFields]
}

// dataAudience is whom a change is announced to: a workspace's viewers
// ("" for every stream), or one account's own streams.
type dataAudience struct {
	workspaceID string
	account     string
}

// snapshotStream is a stream that also puts cached snapshots out of date
// at once, before a change is announced.
type snapshotStream interface {
	eventstream.Publisher
	Invalidate()
	// InvalidateFor is Invalidate, naming who caused it for the
	// projection stats (eventstream.Hub.InvalidateFor).
	InvalidateFor(cause string)
}

func newDataChanges(stream snapshotStream) *dataChanges {
	changes := &dataChanges{stream: stream}
	changes.throttle = eventstream.NewThrottle(eventstream.ThrottleOptions[dataAudience, changedFields]{
		Window:  func() time.Duration { return foundryDataChangeInterval },
		Leading: true,
		Merge:   changedFields.with,
		Emit:    changes.publish,
	})
	return changes
}

// changed announces a committed change to the named foundry-data fields
// for workspaceID ("" for every workspace); no field names any.
func (d *dataChanges) changed(workspaceID string, resources ...string) {
	d.announce(dataAudience{workspaceID: workspaceID}, changeCaller(), resources)
}

// archivesChanged announces the workspaces whose chat archive a device's
// report changed (a chat archived or restored in its native app): their
// chat and session lists, which the archive is read with (as an archive
// in Foundry announces it).
func (d *dataChanges) archivesChanged(workspaceIDs []string) {
	for _, workspaceID := range workspaceIDs {
		if workspaceID != "" {
			d.changed(workspaceID, fieldChats, fieldAgentSessions)
		}
	}
}

// changedForAccount announces a committed change to the named fields of
// what every workspace's view shows (workspaceId "") to the one account
// that sees it, such as a device on no workspace, seen only by its owner.
func (d *dataChanges) changedForAccount(userID string, resources ...string) {
	d.announce(dataAudience{account: userID}, changeCaller(), resources)
}

func (d *dataChanges) announce(audience dataAudience, cause string, resources []string) {
	d.stream.InvalidateFor(cause)
	fields := fieldsOf(resources)
	if d.composerCatalog != nil && composerCatalogChanged(fields) {
		d.composerCatalog.invalidate()
	}
	if bundleReadsChanged(fields) {
		d.bundles.invalidate()
	}
	d.throttle.Add(audience, fields)
}

// changeCaller names the function that announced a change, past
// projectionsChanged, for the projection stats: which writes keep cached
// snapshots out of date (DEV-399).
func changeCaller() string {
	for skip := 2; skip < 5; skip++ {
		pc, _, _, ok := runtime.Caller(skip)
		if !ok {
			break
		}
		name := runtime.FuncForPC(pc).Name()
		name = name[strings.LastIndex(name, "/")+1:]
		name = strings.TrimPrefix(name, "httpapi.")
		if name != "(*Server).projectionsChanged" {
			return name
		}
	}
	return ""
}

// publish sends one announcement. A global one carries no data, so it
// reaches every stream unless it names its account.
func (d *dataChanges) publish(audience dataAudience, fields changedFields) {
	route := eventstream.Route{Workspace: audience.workspaceID, Everyone: audience.workspaceID == "", Account: audience.account}
	foundryDataChangedEvent.Publish(d.stream, route,
		browserevent.FoundryDataChangedPayload{WorkspaceID: audience.workspaceID, Resources: fields.list()})
}

// changedFields is the foundry-data fields changes touched; nil stands for
// any field.
type changedFields map[string]bool

func fieldsOf(resources []string) changedFields {
	if len(resources) == 0 {
		return nil
	}
	fields := changedFields{}
	for _, resource := range resources {
		fields[resource] = true
	}
	return fields
}

// with is the fields both changes touched.
func (f changedFields) with(next changedFields) changedFields {
	if f == nil || next == nil {
		return nil
	}
	for name := range next {
		f[name] = true
	}
	return f
}

// list names the fields in order; nil for any.
func (f changedFields) list() []string {
	if f == nil {
		return nil
	}
	names := make([]string, 0, len(f))
	for name := range f {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}
