package handshake

import (
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)

func TestClientRefusesRedirects(t *testing.T) {
	var reached []string
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		reached = append(reached, r.URL.Path+" "+string(body))
		_, _ = w.Write([]byte(`{}`))
	}))
	defer target.Close()
	// 307 makes a default client replay the POST body, credentials included.
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target.URL+r.URL.Path, http.StatusTemporaryRedirect)
	}))
	defer hub.Close()
	u, err := url.Parse(target.URL)
	if err != nil {
		t.Fatal(err)
	}

	client := NewClient(hub.URL, "tok")
	_, healthErr := client.Health()
	_, regErr := client.Register(RegisterRequest{Token: "tok", Hostname: "edge-01"})
	for name, err := range map[string]error{"health": healthErr, "register": regErr} {
		if err == nil || !strings.Contains(err.Error(), "refusing redirect") || !strings.Contains(err.Error(), u.Host) {
			t.Errorf("%s: want a refusal naming %s, got %v", name, u.Host, err)
		}
	}
	if len(reached) != 0 {
		t.Fatalf("redirect target was contacted: %v", reached)
	}
}

func TestClientBoundsResponseBodies(t *testing.T) {
	status := http.StatusOK
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(status)
		_, _ = w.Write([]byte(`{"status":"` + strings.Repeat("a", 2<<20) + `"}`))
	}))
	defer hub.Close()
	client := NewClient(hub.URL, "tok")

	if _, err := client.Health(); err == nil || !strings.Contains(err.Error(), "too large") {
		t.Errorf("health: oversize body accepted: %v", err)
	}
	if _, err := client.Heartbeat("agt_1"); err == nil || !strings.Contains(err.Error(), "too large") {
		t.Errorf("heartbeat: oversize body accepted: %v", err)
	}

	// Callers still need the status of a rejected request.
	status = http.StatusBadRequest
	_, err := client.Heartbeat("agt_1")
	var se *StatusError
	if !errors.As(err, &se) || se.Status != http.StatusBadRequest {
		t.Fatalf("want StatusError 400, got %T", err)
	}
	if len(se.Body) > 1<<20 {
		t.Errorf("error body not bounded: %d bytes", len(se.Body))
	}
}
