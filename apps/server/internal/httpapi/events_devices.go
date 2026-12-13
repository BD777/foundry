package httpapi

import (
	"context"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/browserevent"
	"github.com/foundry-dev/foundry/apps/server/internal/eventstream"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// A device's message. One status change goes out once per workspace on the
// device, so it keeps snapshots and its publisher drops them once instead
// (deviceEvents): a device on 11 workspaces made 11 snapshot revisions per
// change, and during a reconnect wave no foundry-data snapshot outlived
// them (DEV-399: device_status_changed was 106 of 135 revisions in 17 s).
var deviceStatusChangedEvent = browserevent.Define[browserevent.DeviceStatusChangedPayload](browserevent.DeviceStatusChanged, eventstream.Options{KeepsSnapshot: true})

// deviceRegistrationInterval is the most often device registrations put
// cached snapshots out of date: the first of a burst is announced at once,
// the rest together at the end of the interval after one invalidation. In a
// reconnect wave every device registers each of its workspaces; one
// invalidation each made 39 of 89 snapshot revisions in the first 11 s
// after a restart (DEV-399).
const deviceRegistrationInterval = time.Second

// deviceEvents tells browsers what changed about the devices that serve
// workspaces. A device going online or offline (or its worker update moving
// on) travels as the device itself; what a device's report changed beyond
// that is announced as foundry-data fields to read again (dataChanges).
type deviceEvents struct {
	stream  snapshotStream
	store   store.Store
	data    *dataChanges
	devices deviceProjector
	// reauthorizeOwner ends the streams of a device's owner, which reconnect
	// with the owner's reach as it is now (streamReach is fixed when one
	// opens).
	reauthorizeOwner        func(ctx context.Context, deviceID string)
	workspaceContentChanged func(context.Context, string)
	// registrations holds the registrations of a burst until they are
	// announced together, at most once per registrationInterval
	// (deviceRegistrationInterval).
	registrations        *eventstream.Throttle[struct{}, []store.DaemonRegistration]
	registrationInterval time.Duration
}

// deviceProjector is the device as its event carries it (see
// Server.deviceForEvent).
type deviceProjector interface {
	deviceForEvent(ctx context.Context, deviceID string) (store.DeviceProjection, bool)
}

func newDeviceEvents(stream snapshotStream, db store.Store, data *dataChanges, devices deviceProjector) *deviceEvents {
	events := &deviceEvents{stream: stream, store: db, data: data, devices: devices, registrationInterval: deviceRegistrationInterval}
	events.registrations = eventstream.NewThrottle(eventstream.ThrottleOptions[struct{}, []store.DaemonRegistration]{
		Window:  func() time.Duration { return events.registrationInterval },
		Leading: true,
		Merge:   latestRegistrations,
		Emit: func(_ struct{}, registrations []store.DaemonRegistration) {
			events.announceRegistrations(registrations)
		},
	})
	return events
}

// registrationChanged tells whoever can see the registration's workspace
// that its device's status changed; a device registered without one
// reaches only those who see every workspace. A burst is announced
// together (deviceRegistrationInterval).
func (e *deviceEvents) registrationChanged(registration store.DaemonRegistration) {
	e.registrations.Add(struct{}{}, []store.DaemonRegistration{registration})
}

// latestRegistrations adds next to the registrations waiting, one per
// device and workspace: a later one replaces an earlier in its place.
func latestRegistrations(waiting, next []store.DaemonRegistration) []store.DaemonRegistration {
	for _, registration := range next {
		replaced := false
		for i := range waiting {
			if waiting[i].Device.ID == registration.Device.ID && waiting[i].Workspace.ID == registration.Workspace.ID {
				waiting[i], replaced = registration, true
				break
			}
		}
		if !replaced {
			waiting = append(waiting, registration)
		}
	}
	return waiting
}

// announceRegistrations puts cached snapshots out of date once and sends
// each registration's device event, with the device as it is now: an event
// held back in a burst never carries an older status than one changed sent
// meanwhile.
func (e *deviceEvents) announceRegistrations(registrations []store.DaemonRegistration) {
	if len(registrations) == 0 {
		return
	}
	e.stream.InvalidateFor("device registration")
	devices := map[string]*store.DeviceProjection{}
	for _, registration := range registrations {
		deviceID := registration.Device.ID
		device, read := devices[deviceID]
		if !read {
			if projection, ok := e.devices.deviceForEvent(context.Background(), deviceID); ok {
				device = &projection
			}
			devices[deviceID] = device
		}
		event := browserevent.DeviceStatusChangedPayload{
			WorkspaceID: registration.Workspace.ID,
			DeviceID:    deviceID,
			Status:      registration.Device.Status,
			Device:      device,
		}
		if device != nil {
			event.Status = device.Status
		}
		deviceStatusChangedEvent.Publish(e.stream, eventstream.Route{Workspace: event.WorkspaceID}, event)
	}
}

// changed tells whoever sees the device what it is now, with one device
// event per workspace on it: they reach its workspaces' viewers and its
// owner, an owner of each (see ensureDeviceOwnerMembership). False when it
// is on none, so no device event reaches those who see it.
func (e *deviceEvents) changed(ctx context.Context, deviceID string) bool {
	device, ok := e.devices.deviceForEvent(ctx, deviceID)
	if !ok {
		return false
	}
	workspaces, err := e.store.ListWorkspaces(ctx)
	if err != nil {
		return false
	}
	published := false
	for _, workspace := range workspaces {
		if workspace.DeviceID != deviceID {
			continue
		}
		if !published {
			e.stream.InvalidateFor("device status")
		}
		deviceStatusChangedEvent.Publish(e.stream, eventstream.Route{Workspace: workspace.ID}, browserevent.DeviceStatusChangedPayload{
			WorkspaceID: workspace.ID,
			DeviceID:    deviceID,
			Status:      device.Status,
			Device:      &device,
		})
		published = true
	}
	return published
}

// reported announces what a device's report changed that its status event
// does not carry. A workspace new on the device makes its owner an owner of
// it (ensureDeviceOwnerMembership): their streams reconnect to receive it,
// or a workspace created behind their back, such as one their assistant
// made, would never show its sessions until they reload.
func (e *deviceEvents) reported(ctx context.Context, deviceID string, changes store.DaemonChanges) {
	if changes.Parts.NewWorkspace && e.reauthorizeOwner != nil {
		e.reauthorizeOwner(ctx, deviceID)
	}
	global, workspace := daemonChangeFields(changes.Parts)
	if changes.Global {
		e.data.changed("", global...)
	}
	for _, workspaceID := range changes.Workspaces {
		if workspaceID != "" {
			e.data.changed(workspaceID, workspace...)
			if e.workspaceContentChanged != nil && (changes.Parts.WorkspaceFiles || changes.Parts.Workspace || changes.Parts.NewWorkspace) {
				e.workspaceContentChanged(ctx, workspaceID)
			}
		}
	}
	e.data.archivesChanged(changes.Archives)
}

// daemonChangeFields names the foundry-data fields a device report's
// global change and its workspace change touched; none names any.
func daemonChangeFields(parts store.DaemonChangedParts) (global, workspace []string) {
	if !parts.Known {
		return nil, nil
	}
	add := func(fields *[]string, changed bool, names ...string) {
		if changed {
			*fields = append(*fields, names...)
		}
	}
	// Workspaces show their device's name and the catalog the devices
	// skills came from; agents and agent profiles derive from the device,
	// its health and its profiles; a device's scan folders default until
	// set.
	add(&global, parts.Device, fieldDevices, fieldWorkspaces, fieldPromotedSkills, fieldAgentProfiles, fieldAgents, fieldDeviceSkillRoots)
	add(&global, parts.ProviderHealth, fieldProviderHealth, fieldAgentProfiles, fieldAgents)
	add(&global, parts.AgentProfiles, fieldAgentProfiles, fieldAgents)
	add(&global, parts.NewWorkspace, fieldWorkspaces)
	add(&workspace, parts.Workspace, fieldWorkspaces)
	add(&workspace, parts.Agents, fieldAgents, fieldAgentProfiles)
	add(&workspace, parts.Assets, fieldAssets)
	add(&workspace, parts.WorkspaceFiles, fieldWorkspaceFiles)
	add(&workspace, parts.Chats, fieldChats)
	return global, workspace
}

// reauthorizeDeviceOwner ends the event streams of the device's owner (see
// deviceEvents.reauthorizeOwner).
func (s *Server) reauthorizeDeviceOwner(ctx context.Context, deviceID string) {
	if owner, err := s.store.DeviceOwner(ctx, deviceID); err == nil {
		s.stream.Reauthorize(owner)
	}
}
