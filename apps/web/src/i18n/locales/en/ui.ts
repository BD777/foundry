/** Generic shared controls: alerts, diffs, error fallbacks, sign-in relay. */
export const ui = {
  gallery: {
    open: "Open {{name}}",
    unavailable: "Image could not be loaded",
    previous: "Previous image",
    next: "Next image",
    carousel: "carousel",
    slide: "image",
    thumbnails: "Images",
    photoGallery: "Images",
    position: "{{index}} of {{total}}",
  },
  lightbox: {
    previous: "Previous image",
    next: "Next image",
    close: "Close image preview",
    zoomIn: "Zoom in",
    zoomOut: "Zoom out",
    download: "Download original",
    enterFullscreen: "Full screen",
    exitFullscreen: "Exit full screen",
    loadingOriginal: "Loading the original…",
    progress: "{{received}} / {{total}} received",
    progressUnknown: "{{received}} received",
    failed: "The original could not be loaded",
    downloadFailed: "The original could not be downloaded",
    retry: "Retry",
    reason: {
      offline: "The device is offline. Reconnect it, then retry.",
      slow: "The device took too long to send the image. Try again.",
      missing: "The original image was deleted.",
      outside:
        "This image is outside the workspace attachments, so it cannot be shown.",
      removed:
        "This screenshot was removed: a chat keeps its newest 200 screenshots (50 MB).",
      unavailable:
        "The image could not be read. Check the device connection and retry.",
    },
    dialog: "Image preview",
    position: "{{index}} of {{total}}",
  },
  toast: {
    label: "Notification",
    viewport: "Notifications (F8)",
    close: "Dismiss notification",
  },
  alert: {
    diagnosticDetails: "Diagnostic details",
  },
  status: {
    open: "{{status}} — show details",
    details: "App status",
  },
  dialog: {
    close: "Close {{title}}",
  },
  errorBoundary: {
    title: "{{label}} could not be displayed",
    stillAvailable: "Other areas of Foundry are still available.",
    reload: "Reload page",
    tryAgain: "Try again",
  },
  fileDiff: {
    layout: "Diff layout",
    unified: "Unified",
    split: "Side by side",
    calculating: "Calculating this file’s diff…",
    noChanges: "No text changes.",
    addedLine: "Added line",
    removedLine: "Removed line",
    errors: {
      timedOut:
        "Diff timed out. Download the archives for external comparison.",
      display: "Could not display this diff.",
      worker: "Could not load the diff worker.",
      failed: "Could not calculate this file diff.",
      longLines:
        "This file contains very long lines. Download the archives for external comparison.",
      tooLarge:
        "This file is too large for inline diff. Download the archives for the complete contents.",
      timeLimit:
        "Diff computation reached its time limit. Download the archives to compare externally.",
      tooManyLines:
        "This diff has more than 5,000 lines. Download the archives to inspect all changes.",
    },
    /** The same failures for a file that can be opened instead. */
    fileErrors: {
      timedOut: "The diff took too long. View the file instead.",
      display: "Could not display this diff. View the file instead.",
      worker: "Could not load the diff worker. View the file instead.",
      failed: "Could not calculate this diff. View the file instead.",
      longLines:
        "This file has very long lines, so no diff is shown. View the file instead.",
      tooLarge: "This file is too large to diff here. View the file instead.",
      timeLimit: "The diff took too long. View the file instead.",
      tooManyLines:
        "This diff has more than 5,000 lines, too many to show here. View the file instead.",
    },
  },
  fileTree: {
    filter: "Filter files",
    filterPlaceholder: "Filter files…",
    clearFilter: "Clear filter",
    view: "File view",
    tree: "Tree",
    list: "List",
    noMatches: "No files match “{{query}}”.",
    lineChanges: "{{added}} lines added, {{removed}} removed",
    rowActions: "Actions for {{name}}",
  },
  setupChecklist: {
    states: {
      done: "Done",
      needed: "Needs action",
      running: "In progress",
      failed: "Failed",
      info: "Note",
    },
    details: "Details",
  },
  selectMenu: {
    placeholder: "Select",
  },
  text: {
    showMore: "Show more",
    showLess: "Show less",
  },
  slashMenu: {
    unavailable: "No skills available.",
    browse: "Browse all skills",
    more: "Show more skills",
    search: "Search skills",
    refine: "Type more to narrow the results.",
    assistant: "This Assistant",
    offline: "Device offline",
    loading: "Loading skills…",
    failed: "Couldn’t load skills.",
    runtimeUnavailable: "Runtime skills unavailable.",
    cached: "Last checked {{time}}",
    label: "Skills",
    empty: "No skills match “{{query}}”.",
    packageTag: "{{name}} package",
  },
};
