package handshake

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// The hub resolves absent findings only when told what was dropped, so "nothing"
// must reach it as [] rather than be left out.
func TestVulnsUploadSendsDroppedSeverities(t *testing.T) {
	var body string
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		body = string(raw)
		w.WriteHeader(http.StatusAccepted)
		_, _ = w.Write([]byte(`{}`))
	}))
	defer hub.Close()

	for _, tc := range []struct {
		dropped []string
		want    string
	}{
		{[]string{}, `"droppedSeverities":[]`},
		{[]string{"LOW", "UNKNOWN"}, `"droppedSeverities":["LOW","UNKNOWN"]`},
		{nil, `"droppedSeverities":null`},
	} {
		if err := NewClient(hub.URL, "tok").IngestVulnsScan(context.Background(), "agt_1", []byte(`{}`), "host_posture", tc.dropped, tc.dropped, nil); err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(body, tc.want) {
			t.Errorf("body = %s, want %s", body, tc.want)
		}
		if paths := strings.Replace(tc.want, "droppedSeverities", "unreadablePaths", 1); !strings.Contains(body, paths) {
			t.Errorf("body = %s, want %s", body, paths)
		}
	}
}
