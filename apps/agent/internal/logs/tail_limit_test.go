package logs

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestReadNewLinesTruncatesLongLineWithoutLoadingIt(t *testing.T) {
	path := filepath.Join(t.TempDir(), "big.log")
	huge := strings.Repeat("x", 32<<20)
	if err := os.WriteFile(path, []byte(huge+"\nnext\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	huge = ""

	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	lines, off, err := ReadNewLines(path, 0, 10)
	runtime.ReadMemStats(&after)
	if err != nil {
		t.Fatal(err)
	}
	if len(lines) != 2 || lines[1].Text != "next" {
		t.Fatalf("lines=%d", len(lines))
	}
	if n := len(lines[0].Text); n > 8000 || n < 7000 {
		t.Fatalf("long line length=%d, want truncated to 8000", n)
	}
	if off != 32<<20+6 {
		t.Fatalf("offset=%d", off)
	}
	if used := after.TotalAlloc - before.TotalAlloc; used > 4<<20 {
		t.Fatalf("allocated %d bytes reading a 32 MiB line", used)
	}
}

func TestReadNewLinesTruncatesOnRuneBoundaryAndDropsNUL(t *testing.T) {
	path := filepath.Join(t.TempDir(), "utf8.log")
	if err := os.WriteFile(path, []byte("a"+strings.Repeat("é", 10000)+"\nb\x00c\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	lines, _, err := ReadNewLines(path, 0, 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(lines) != 2 || len(lines[0].Text) > 8000 || !utf8.ValidString(lines[0].Text) {
		t.Fatalf("bad truncation: n=%d", len(lines))
	}
	// Postgres rejects NUL in text, which would fail every retry of the batch.
	if lines[1].Text != "bc" {
		t.Fatalf("NUL kept: %q", lines[1].Text)
	}
}
