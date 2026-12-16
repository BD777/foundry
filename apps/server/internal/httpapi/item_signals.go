package httpapi

import "time"

// Signals waiting on an item (DEV-324) are the assistant's
// (assistant.SendWaitingItemSignals); the server pumps them every
// itemSignalPumpInterval. Item escalation (DEV-422) is the assistant's item
// watch (assistant/itemwatch), run as the item-watch background job.
const itemSignalPumpInterval = 5 * time.Second
