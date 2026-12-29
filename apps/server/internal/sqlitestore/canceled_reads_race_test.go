//go:build race

package sqlitestore

// The race detector makes each canceled read many times slower; the full
// count runs without it.
const canceledReads = 1000
