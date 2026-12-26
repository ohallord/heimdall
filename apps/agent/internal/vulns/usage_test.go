package vulns

import (
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
)

func fakeProc(t *testing.T, processes map[string][2]string) string {
	t.Helper()
	proc := t.TempDir()
	write := func(path, content string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write(filepath.Join(proc, "sys", "kernel", "osrelease"), "7.0.0-56-generic\n")
	for pid, p := range processes {
		write(filepath.Join(proc, pid, "cmdline"), p[0])
		write(filepath.Join(proc, pid, "comm"), p[1]+"\n")
	}
	return proc
}

func TestSnapshotRuntimeReadsProcessNamesWithoutArguments(t *testing.T) {
	proc := fakeProc(t, map[string][2]string{
		"1":    {"/usr/local/bin/tool\x00--password=hunter2\x00", "tool"},
		"2":    {"/usr/local/bin/k3s server --token=hunter2\x00", "k3s-server"},
		"3":    {"", "kworker/0:1"},
		"4":    {"postgres: admin db idle\x00", "postgres"},
		"self": {"/usr/bin/ignored\x00", "ignored"},
	})

	got := snapshotRuntime("/", proc)
	if got == nil || got.KernelRelease != "7.0.0-56-generic" {
		t.Fatalf("runtime = %+v", got)
	}
	want := []string{"/usr/local/bin/k3s", "/usr/local/bin/tool", "k3s-server", "kworker/0:1", "postgres", "tool"}
	if !slices.Equal(got.Processes, want) {
		t.Fatalf("processes = %q, want %q", got.Processes, want)
	}
}

func TestSnapshotRuntimeHasNoProcessesForAnotherRoot(t *testing.T) {
	proc := fakeProc(t, map[string][2]string{"1": {"/usr/local/bin/tool\x00", "tool"}})

	got := snapshotRuntime("/host", proc)
	if got == nil || got.KernelRelease != "7.0.0-56-generic" || got.Processes != nil {
		t.Fatalf("runtime = %+v, want the kernel release only", got)
	}
}

func TestSnapshotRuntimeWithoutProc(t *testing.T) {
	if got := snapshotRuntime("/", t.TempDir()); got != nil {
		t.Fatalf("runtime = %+v, want nil", got)
	}
}

// A cut list would label running binaries as idle, so it is left out altogether.
func TestSnapshotRuntimeLeavesOutAnOversizedProcessList(t *testing.T) {
	processes := map[string][2]string{}
	for i := 1; i <= 600; i++ {
		processes[strconv.Itoa(i)] = [2]string{"/" + strings.Repeat("d", 300) + strconv.Itoa(i), "x"}
	}

	got := snapshotRuntime("/", fakeProc(t, processes))
	if got == nil || got.Processes != nil {
		t.Fatalf("processes should be unknown, got %d", len(got.Processes))
	}
}
