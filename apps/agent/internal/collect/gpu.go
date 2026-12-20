package collect

import (
	"context"
	"encoding/csv"
	"errors"
	"os/exec"
	"strconv"
	"strings"
	"time"
)

const nvidiaSMIQuery = "index,uuid,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw"
const nvidiaSMITimeout = 2 * time.Second

const mibBytes = 1024 * 1024

// CommandRunner runs a subprocess; used for nvidia-smi in tests.
type CommandRunner func(name string, args ...string) ([]byte, error)

func defaultNvidiaSMIRunner(name string, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), nvidiaSMITimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, name, args...)
	out, err := cmd.Output()
	if errors.Is(err, exec.ErrNotFound) {
		return nil, err
	}
	return out, err
}

func readGPUs(run CommandRunner) []GPUSample {
	if run == nil {
		run = defaultNvidiaSMIRunner
	}
	out, err := run("nvidia-smi", "--query-gpu="+nvidiaSMIQuery, "--format=csv,noheader,nounits")
	if err != nil || len(strings.TrimSpace(string(out))) == 0 {
		return nil
	}
	parsed := parseGPUSMIOutput(string(out))
	if len(parsed) == 0 {
		return nil
	}
	return parsed
}

func parseGPUSMIOutput(body string) []GPUSample {
	var out []GPUSample
	for line := range strings.SplitSeq(strings.TrimSpace(body), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		s, ok := parseGPUSMIRow(line)
		if !ok {
			continue
		}
		out = append(out, s)
	}
	return out
}

func parseGPUSMIRow(line string) (GPUSample, bool) {
	r := csv.NewReader(strings.NewReader(line))
	r.TrimLeadingSpace = true
	fields, err := r.Read()
	if err != nil || len(fields) < 8 {
		return GPUSample{}, false
	}
	idx, err := strconv.Atoi(strings.TrimSpace(fields[0]))
	if err != nil {
		return GPUSample{}, false
	}
	uuid := strings.TrimSpace(fields[1])
	name := strings.TrimSpace(fields[2])
	util, err := strconv.ParseFloat(strings.TrimSpace(fields[3]), 64)
	if err != nil {
		return GPUSample{}, false
	}
	memUsedMiB, err := strconv.ParseFloat(strings.TrimSpace(fields[4]), 64)
	if err != nil {
		return GPUSample{}, false
	}
	memTotalMiB, err := strconv.ParseFloat(strings.TrimSpace(fields[5]), 64)
	if err != nil {
		return GPUSample{}, false
	}
	temp, err := strconv.ParseFloat(strings.TrimSpace(fields[6]), 64)
	if err != nil {
		return GPUSample{}, false
	}
	power, err := strconv.ParseFloat(strings.TrimSpace(fields[7]), 64)
	if err != nil {
		return GPUSample{}, false
	}
	return GPUSample{
		Index:         idx,
		UUID:          uuid,
		Name:          name,
		UtilPercent:   util,
		MemUsedBytes:  int64(memUsedMiB * mibBytes),
		MemTotalBytes: int64(memTotalMiB * mibBytes),
		TemperatureC:  temp,
		PowerW:        power,
	}, true
}
