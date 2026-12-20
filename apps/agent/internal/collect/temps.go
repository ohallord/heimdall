package collect

import (
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

// TempSample is one hwmon temperature reading.
type TempSample struct {
	Sensor  string  `json:"sensor"`
	Celsius float64 `json:"celsius"`
}

func readTemperatures(sysRoot string) []TempSample {
	dirs, _ := filepath.Glob(filepath.Join(sysRoot, "class/hwmon/hwmon*"))
	sort.Strings(dirs)
	var out []TempSample
	for _, d := range dirs {
		hw := readTrim(filepath.Join(d, "name"))
		inputs, _ := filepath.Glob(filepath.Join(d, "temp*_input"))
		sort.Strings(inputs)
		for _, in := range inputs {
			milli, err := strconv.ParseInt(readTrim(in), 10, 64)
			if err != nil {
				continue
			}
			base := strings.TrimSuffix(filepath.Base(in), "_input")
			label := readTrim(filepath.Join(d, base+"_label"))
			if label == "" {
				label = strings.TrimSpace(hw + " " + base)
			}
			if label == "" {
				label = filepath.Base(d) + " " + base
			}
			out = append(out, TempSample{Sensor: label, Celsius: float64(milli) / 1000})
		}
	}
	return out
}

func readTrim(path string) string {
	raw, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(raw))
}
