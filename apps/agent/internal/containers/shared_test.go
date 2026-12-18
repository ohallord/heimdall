package containers

import (
	"net"
	"net/http"
	"path/filepath"
	"sync/atomic"
	"testing"
)

// TestSharedRuntimeDoesNotLeakConnections runs many collection ticks against a
// unix socket and asserts the number of accepted connections stays bounded.
func TestSharedRuntimeDoesNotLeakConnections(t *testing.T) {
	sock := filepath.Join(t.TempDir(), "docker.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	var accepted int32
	srv := &http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte("[]"))
		}),
		ConnState: func(_ net.Conn, s http.ConnState) {
			if s == http.StateNew {
				atomic.AddInt32(&accepted, 1)
			}
		},
	}
	go srv.Serve(ln)
	t.Cleanup(func() { srv.Close() })

	t.Setenv("DOCKER_HOST_SOCKET", sock)
	resetSharedRuntime()

	for i := 0; i < 25; i++ {
		if _, err := Collect(SharedRuntime()); err != nil {
			t.Fatalf("tick %d: %v", i, err)
		}
	}
	if n := atomic.LoadInt32(&accepted); n > 2 {
		t.Fatalf("accepted %d socket connections over 25 ticks, want <= 2", n)
	}
}
