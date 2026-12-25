package collect

import (
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

// fakeDocker serves the two endpoints readContainers uses on a unix socket and
// counts accepted and still-open connections.
func fakeDocker(t *testing.T) (socket string, accepted, open *atomic.Int64) {
	t.Helper()
	// t.TempDir() can exceed the unix socket path limit on macOS.
	dir, err := os.MkdirTemp("", "hd")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	socket = filepath.Join(dir, "d.sock")
	ln, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	accepted, open = &atomic.Int64{}, &atomic.Int64{}
	srv := &http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if strings.HasSuffix(r.URL.Path, "/stats") {
				_, _ = w.Write([]byte(`{"memory_stats":{"usage":1,"limit":2}}` + "\n"))
				return
			}
			_, _ = w.Write([]byte(`[{"Id":"a","Names":["/a"]},{"Id":"b"},{"Id":"c"},{"Id":"d"},{"Id":"e"},{"Id":"f"}]` + "\n"))
		}),
		ConnState: func(_ net.Conn, s http.ConnState) {
			switch s {
			case http.StateNew:
				accepted.Add(1)
				open.Add(1)
			case http.StateClosed, http.StateHijacked:
				open.Add(-1)
			}
		},
	}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })
	return socket, accepted, open
}

func TestReadContainersReusesConnections(t *testing.T) {
	socket, accepted, open := fakeDocker(t)
	const ticks = 40
	for i := 0; i < ticks; i++ {
		if got := len(readContainers(socket)); got != 6 {
			t.Fatalf("tick %d: containers=%d", i, got)
		}
	}
	if n := accepted.Load(); n > 4 {
		t.Fatalf("%d connections accepted over %d ticks, want at most 4", n, ticks)
	}
	if n := open.Load(); n > 4 {
		t.Fatalf("%d connections still open, want at most 4", n)
	}
}
