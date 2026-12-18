package containers

import "sync"

var (
	sharedMu sync.Mutex
	shared   Runtime
)

// SharedRuntime returns the container runtime to use for collection. A
// detected runtime is created once and reused so its HTTP transport (and
// keep-alive socket connection) is not rebuilt every tick. While no runtime
// is detected it re-checks on each call, so a daemon started later is found.
func SharedRuntime() Runtime {
	sharedMu.Lock()
	defer sharedMu.Unlock()
	if shared == nil {
		shared = DetectRuntime()
	}
	return shared
}

func resetSharedRuntime() {
	sharedMu.Lock()
	defer sharedMu.Unlock()
	shared = nil
}
