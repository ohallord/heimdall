package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// The tests below run `agent run` in a copy of the test binary, so that it can be
// sent a real signal.
const runLoopEnv = "HEIMDALL_TEST_RUN_LOOP"

func TestMain(m *testing.M) {
	if os.Getenv(runLoopEnv) == "1" {
		runLoop(nil)
		os.Exit(0)
	}
	os.Exit(m.Run())
}

type scanningAgent struct {
	cmd      *exec.Cmd
	exited   chan error
	trivyPID int
	// The agent tails this file, and each log upload the hub receives is counted.
	logPath string
	uploads chan struct{}
}

// startScanningAgent starts an agent against a fake hub and a fake trivy that
// never finishes, and returns once the initial host posture scan is running.
func startScanningAgent(t *testing.T) *scanningAgent {
	t.Helper()
	a := &scanningAgent{exited: make(chan error, 1), uploads: make(chan struct{}, 100)}
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		if r.URL.Path == "/api/v1/agents/register" {
			w.WriteHeader(http.StatusCreated)
			_, _ = io.WriteString(w, `{"agentId":"a1","hostname":"test"}`)
			return
		}
		if r.URL.Path == "/api/v1/agents/logs" {
			select {
			case a.uploads <- struct{}{}:
			default:
			}
		}
		_, _ = io.WriteString(w, `{}`)
	}))
	t.Cleanup(hub.Close)

	// The agent refuses symlinked log paths, and macOS's temp dir is behind one.
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	a.logPath = filepath.Join(dir, "app.log")
	root := filepath.Join(dir, "root")
	if err := os.Mkdir(root, 0o755); err != nil {
		t.Fatal(err)
	}
	pidFile := filepath.Join(dir, "trivy.pid")
	trivy := filepath.Join(dir, "trivy")
	script := "#!/bin/sh\necho $$ > '" + pidFile + ".new'\nmv '" + pidFile + ".new' '" + pidFile + "'\nexec sleep 60\n"
	if err := os.WriteFile(trivy, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}

	a.cmd = exec.Command(os.Args[0])
	a.cmd.Env = append(os.Environ(),
		runLoopEnv+"=1",
		"HEIMDALL_HUB_URL="+hub.URL,
		"HEIMDALL_BOOTSTRAP_TOKEN=test-token",
		"HEIMDALL_STATE_DIR="+filepath.Join(dir, "state"),
		"HEIMDALL_HOST_ROOT="+root,
		"HEIMDALL_HOST_POSTURE=true",
		"HEIMDALL_TRIVY_BIN="+trivy,
		"HEIMDALL_INTERVAL=200ms",
		"HEIMDALL_ENABLE_K8S=false",
		"HEIMDALL_LOG_PATHS="+a.logPath,
	)
	a.cmd.Stdout, a.cmd.Stderr = os.Stdout, os.Stderr
	if err := a.cmd.Start(); err != nil {
		t.Fatal(err)
	}
	go func() { a.exited <- a.cmd.Wait() }()
	t.Cleanup(func() {
		_ = a.cmd.Process.Kill()
		if a.trivyPID > 0 {
			_ = syscall.Kill(a.trivyPID, syscall.SIGKILL)
		}
	})

	deadline := time.Now().Add(20 * time.Second)
	for a.trivyPID == 0 {
		if raw, err := os.ReadFile(pidFile); err == nil {
			a.trivyPID, _ = strconv.Atoi(strings.TrimSpace(string(raw)))
		}
		if time.Now().After(deadline) {
			t.Fatal("trivy was never started")
		}
		time.Sleep(20 * time.Millisecond)
	}
	return a
}

// systemd waits for the agent to exit, and kills it after its stop timeout.
func TestRunStopsDuringAHostPostureScan(t *testing.T) {
	a := startScanningAgent(t)
	if err := a.cmd.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-a.exited:
		if err != nil {
			t.Fatalf("agent exit: %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("agent still running 10s after SIGTERM")
	}
	if err := syscall.Kill(a.trivyPID, 0); err == nil {
		t.Error("trivy was left running")
	}
}

// Metrics and logs share the sample loop, and only logs can be collected on every
// OS the tests run on.
func TestRunKeepsSamplingDuringAHostPostureScan(t *testing.T) {
	a := startScanningAgent(t)
	// Written once the scan runs, so only the sample loop can pick it up.
	if err := os.WriteFile(a.logPath, []byte("hello\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	select {
	case <-a.uploads:
	case <-time.After(10 * time.Second):
		t.Fatal("nothing sent while the scan runs")
	}
}
