package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/heimdall-ops/heimdall/apps/agent/internal/config"
	"github.com/heimdall-ops/heimdall/apps/agent/internal/handshake"
)

// Hub limits: apps/hub/src/app/api/v1/agents/logs/route.ts and lib/logs/ingest.ts.
const (
	hubLogBodyCap = 2 << 20
	hubLogLineCap = 500
)

type logHub struct {
	status int
	bodies []int
	got    []string
}

func newLogHub(t *testing.T) (*logHub, *handshake.Client) {
	t.Helper()
	h := &logHub{status: http.StatusAccepted}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var p handshake.LogsIngestPayload
		_ = json.Unmarshal(raw, &p)
		h.bodies = append(h.bodies, len(raw))
		if h.status == http.StatusAccepted {
			if len(raw) > hubLogBodyCap || len(p.Lines) > hubLogLineCap {
				t.Errorf("batch over hub limits: bytes=%d lines=%d", len(raw), len(p.Lines))
			}
			for _, l := range p.Lines {
				h.got = append(h.got, l.Line)
			}
		}
		w.WriteHeader(h.status)
		_, _ = w.Write([]byte(`{"accepted":true}`))
	}))
	t.Cleanup(srv.Close)
	return h, handshake.NewClient(srv.URL, "tok")
}

func writeLog(t *testing.T, name, content string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), name)
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestPushLogsKeepsOffsetUntilHubAccepts(t *testing.T) {
	for _, status := range []int{500, 503, 401, 403, 404, 429, 408} {
		t.Run(fmt.Sprint(status), func(t *testing.T) {
			hub, client := newLogHub(t)
			cfg := config.Config{LogPaths: []string{writeLog(t, "a.log", "one\ntwo\n")}}
			offsets := map[string]int64{}
			hub.status = status
			if err := pushLogs(client, "agt", cfg, offsets); err == nil {
				t.Fatal("want error")
			}
			hub.status = http.StatusAccepted
			if err := pushLogs(client, "agt", cfg, offsets); err != nil {
				t.Fatal(err)
			}
			if strings.Join(hub.got, ",") != "one,two" {
				t.Fatalf("delivered %v", hub.got)
			}
			if offsets[cfg.LogPaths[0]] != 8 {
				t.Fatalf("offset=%d", offsets[cfg.LogPaths[0]])
			}
		})
	}
}

func TestPushLogsSkipsPermanentlyRejectedBatch(t *testing.T) {
	for _, status := range []int{400, 413, 422} {
		t.Run(fmt.Sprint(status), func(t *testing.T) {
			hub, client := newLogHub(t)
			cfg := config.Config{LogPaths: []string{writeLog(t, "a.log", "one\n")}}
			offsets := map[string]int64{}
			hub.status = status
			if err := pushLogs(client, "agt", cfg, offsets); err == nil || !strings.Contains(err.Error(), "skipping") {
				t.Fatalf("want a logged skip, got %v", err)
			}
			if offsets[cfg.LogPaths[0]] != 4 {
				t.Fatalf("offset=%d, rejected batch would be resent forever", offsets[cfg.LogPaths[0]])
			}
		})
	}
}

func TestPushLogsStaysUnderHubLimitsAndDeliversEverything(t *testing.T) {
	hub, client := newLogHub(t)
	var paths []string
	want := 0
	for p := 0; p < 4; p++ {
		var b strings.Builder
		for i := 0; i < 250; i++ {
			// "<" encodes as six bytes in JSON.
			b.WriteString(strings.Repeat("<", 9000) + "\n")
			want++
		}
		paths = append(paths, writeLog(t, fmt.Sprintf("%d.log", p), b.String()))
	}
	cfg := config.Config{LogPaths: paths}
	offsets := map[string]int64{}
	for i := 0; i < 200 && len(hub.got) < want; i++ {
		if err := pushLogs(client, "agt", cfg, offsets); err != nil {
			t.Fatal(err)
		}
	}
	if len(hub.got) != want {
		t.Fatalf("delivered %d lines, want %d", len(hub.got), want)
	}
}
