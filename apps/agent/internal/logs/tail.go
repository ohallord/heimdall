package logs

import (
	"bufio"
	"fmt"
	"io"
	"os"
	"strings"
	"unicode/utf8"
)

// MaxLineBytes is the longest line kept; the hub stores 8000 characters.
const MaxLineBytes = 8000

type Line struct {
	Source string
	Text   string
	// End is the file offset just past this line.
	End int64
}

// ReadNewLines reads lines from path after offset bytes and returns the new
// offset (for subsequent polls). Missing files return empty with offset 0.
func ReadNewLines(path string, offset int64, maxLines int) ([]Line, int64, error) {
	path = strings.TrimSpace(path)
	if path == "" {
		return nil, offset, fmt.Errorf("path is required")
	}
	if maxLines <= 0 {
		maxLines = 200
	}

	f, err := openLog(path)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, 0, nil
		}
		return nil, offset, err
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil {
		return nil, offset, err
	}
	if !info.Mode().IsRegular() {
		return nil, offset, fmt.Errorf("refusing to read %s: not a regular file", path)
	}
	size := info.Size()
	if offset > size {
		// File rotated/truncated — restart from beginning.
		offset = 0
	}
	if offset > 0 {
		if _, err := f.Seek(offset, io.SeekStart); err != nil {
			return nil, offset, err
		}
	}

	reader := bufio.NewReaderSize(f, 64*1024)
	var lines []Line
	pos := offset
	for len(lines) < maxLines {
		text, n, err := readLine(reader)
		if n > 0 {
			pos += n
			if strings.TrimSpace(text) != "" {
				lines = append(lines, Line{Source: path, Text: text, End: pos})
			}
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			return lines, pos, err
		}
	}
	return lines, pos, nil
}

// readLine consumes one line, keeping at most MaxLineBytes of it in memory.
// n is the number of bytes consumed. NUL bytes are dropped: the hub's database
// rejects them.
func readLine(r *bufio.Reader) (text string, n int64, err error) {
	var kept []byte
	for {
		chunk, rerr := r.ReadSlice('\n')
		n += int64(len(chunk))
		// One byte over the cap shows whether the line was cut.
		if room := MaxLineBytes + 1 - len(kept); room > 0 {
			kept = append(kept, chunk[:min(room, len(chunk))]...)
		}
		if rerr != bufio.ErrBufferFull {
			err = rerr
			break
		}
	}
	text = strings.TrimRight(string(kept), "\r\n")
	if len(text) > MaxLineBytes {
		cut := MaxLineBytes
		for cut > 0 && !utf8.RuneStart(text[cut]) {
			cut--
		}
		text = text[:cut]
	}
	return strings.ReplaceAll(text, "\x00", ""), n, err
}

// ReadAllLines reads an entire small fixture/file (tests / one-shot collect).
func ReadAllLines(path string) ([]Line, error) {
	lines, _, err := ReadNewLines(path, 0, 100000)
	return lines, err
}
