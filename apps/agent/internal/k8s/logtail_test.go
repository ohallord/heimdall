package k8s

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
)

func TestEnrichPodsCapsLogTails(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/log") {
			// "<" encodes as six bytes in JSON.
			for i := 0; i < 80; i++ {
				_, _ = fmt.Fprintf(w, "%03d %s\n", i, strings.Repeat("<", 1000))
			}
			_, _ = fmt.Fprint(w, "last line\n")
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprint(w, `{"kind":"EventList","apiVersion":"v1","items":[]}`)
	}))
	defer srv.Close()
	client, err := kubernetes.NewForConfig(&rest.Config{Host: srv.URL, QPS: 10000, Burst: 10000})
	if err != nil {
		t.Fatal(err)
	}
	pods := make([]PodHealth, 100)
	for i := range pods {
		pods[i] = PodHealth{Namespace: "ns", Name: fmt.Sprintf("p%d", i)}
	}

	out := (&ClientsetReader{Client: client}).EnrichPods(context.Background(), pods)

	total := 0
	for _, p := range out {
		raw, _ := json.Marshal(p.LogTail)
		if len(raw) > 8<<10+2 {
			t.Fatalf("%s: tail is %d encoded bytes", p.Name, len(raw))
		}
		total += len(raw)
	}
	if total > 256<<10+2*len(out) {
		t.Fatalf("total tails %d encoded bytes", total)
	}
	if !strings.HasSuffix(out[0].LogTail, "last line\n") {
		t.Fatalf("tail does not end with the newest line")
	}
	// A cut line would lose the key that lets the hub redact its value.
	for _, line := range strings.Split(strings.TrimSpace(out[0].LogTail), "\n") {
		if line != "last line" && len(line) != 1004 {
			t.Fatalf("partial line kept (len %d)", len(line))
		}
	}
}
