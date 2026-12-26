package handshake

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

// The hub can take minutes to store a first rootfs scan, so the vulns upload must not
// share the short timeout every other request has.
func TestVulnsUploadHasItsOwnTimeout(t *testing.T) {
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		time.Sleep(200 * time.Millisecond)
		w.WriteHeader(http.StatusAccepted)
		_, _ = w.Write([]byte(`{}`))
	}))
	defer hub.Close()
	client := NewClient(hub.URL, "tok")
	if client.httpClient.Timeout != 30*time.Second {
		t.Fatalf("default timeout = %s, want 30s", client.httpClient.Timeout)
	}
	client.httpClient.Timeout = 20 * time.Millisecond

	if err := client.IngestVulnsScan(context.Background(), "agt_1", []byte(`{}`), "host_posture", nil, nil, nil); err != nil {
		t.Errorf("vulns upload used the general timeout: %v", err)
	}
	if _, err := client.Heartbeat("agt_1"); err == nil {
		t.Error("heartbeat did not keep the general timeout")
	}
}

func TestVulnsUploadRefusesRedirects(t *testing.T) {
	reached := false
	target := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { reached = true }))
	defer target.Close()
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target.URL, http.StatusTemporaryRedirect)
	}))
	defer hub.Close()

	if err := NewClient(hub.URL, "tok").IngestVulnsScan(context.Background(), "agt_1", []byte(`{}`), "host_posture", nil, nil, nil); err == nil {
		t.Error("redirect followed")
	}
	if reached {
		t.Error("redirect target was contacted")
	}
}
