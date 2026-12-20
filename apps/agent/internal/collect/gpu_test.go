package collect

import (
	"errors"
	"os"
	"testing"
)

func TestParseGPUSMIOutput(t *testing.T) {
	raw, err := os.ReadFile("testdata/nvidia_smi.csv")
	if err != nil {
		t.Fatal(err)
	}
	got := parseGPUSMIOutput(string(raw))
	if len(got) != 2 {
		t.Fatalf("got %d samples: %+v", len(got), got)
	}
	a := got[0]
	if a.Index != 0 || a.UUID != "GPU-deadbeef-1111-2222-3333-444444444444" ||
		a.Name != "NVIDIA GeForce RTX 5060 Ti" || a.UtilPercent != 12 ||
		a.MemUsedBytes != 1024*1024*1024 || a.MemTotalBytes != 16384*1024*1024 ||
		a.TemperatureC != 55 || a.PowerW != 85.5 {
		t.Fatalf("first gpu %+v", a)
	}
	b := got[1]
	if b.Index != 1 || b.UtilPercent != 0 || b.MemUsedBytes != 512*1024*1024 {
		t.Fatalf("second gpu %+v", b)
	}
}

func TestParseGPUSMIOutputSkipsMalformedRow(t *testing.T) {
	got := parseGPUSMIOutput("0, GPU-ok, Name, 1, 1, 2, 3, 4\nnot,a,valid,row\n")
	if len(got) != 1 || got[0].UUID != "GPU-ok" {
		t.Fatalf("%+v", got)
	}
}

func TestReadGPUsFromFixture(t *testing.T) {
	run := func(name string, args ...string) ([]byte, error) {
		return os.ReadFile("testdata/nvidia_smi.csv")
	}
	got := readGPUs(run)
	if len(got) != 2 {
		t.Fatalf("%+v", got)
	}
}

func TestReadGPUsErrorsReturnNil(t *testing.T) {
	fail := errors.New("boom")
	cases := []struct {
		name string
		run  CommandRunner
	}{
		{"exit", func(string, ...string) ([]byte, error) { return nil, fail }},
		{"empty", func(string, ...string) ([]byte, error) { return []byte("\n"), nil }},
		{"missing", func(string, ...string) ([]byte, error) { return nil, os.ErrNotExist }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if g := readGPUs(tc.run); g != nil {
				t.Fatalf("expected nil, got %+v", g)
			}
		})
	}
}
