package handshake

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/heimdall-ops/heimdall/apps/agent/internal/vulns"
)

func TestIngestVulnsScanSendsHostRuntime(t *testing.T) {
	var body string
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		body = string(raw)
		w.WriteHeader(http.StatusAccepted)
		_, _ = w.Write([]byte(`{}`))
	}))
	defer hub.Close()

	runtime := &vulns.HostRuntime{KernelRelease: "7.0.0-56-generic", Processes: []string{"tool"}}
	client := NewClient(hub.URL, "tok")
	if err := client.IngestVulnsScan(context.Background(), "agt_1", []byte(`{}`), "host_posture", nil, nil, runtime); err != nil {
		t.Fatal(err)
	}
	if want := `"hostRuntime":{"kernelRelease":"7.0.0-56-generic","processes":["tool"]}`; !strings.Contains(body, want) {
		t.Fatalf("body = %s, want %s", body, want)
	}

	if err := client.IngestVulnsScan(context.Background(), "agt_1", []byte(`{}`), "host_posture", nil, nil, nil); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(body, "hostRuntime") {
		t.Fatalf("body = %s, want no hostRuntime", body)
	}
}
