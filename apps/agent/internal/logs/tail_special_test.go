//go:build linux || darwin

package logs

import (
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

// A FIFO planted in a log directory must not block the agent.
func TestReadNewLinesRefusesNonRegularFiles(t *testing.T) {
	dir := t.TempDir()
	fifo := filepath.Join(dir, "app.log")
	if err := syscall.Mkfifo(fifo, 0o600); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{fifo, dir} {
		done := make(chan error, 1)
		go func() {
			_, _, err := ReadNewLines(path, 0, 10)
			done <- err
		}()
		select {
		case err := <-done:
			if err == nil || !strings.Contains(err.Error(), "not a regular file") {
				t.Errorf("%s: want a not-a-regular-file error, got %v", path, err)
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("%s: ReadNewLines blocked", path)
		}
	}
}
