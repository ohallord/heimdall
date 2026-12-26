package vulns

import (
	"encoding/json"
	"fmt"
	"log"
	"slices"
	"strings"
	"unicode/utf8"
)

// The hub rejects a vulns upload over 10 MiB; the envelope around the report
// needs a little of that.
const maxReportBytes = 9 << 20

const maxTextBytes = 500

// The report types hold only what the hub's parser (lib/security/trivy.ts) reads.
type trivyReport struct {
	Results []trivyResult
}

type trivyResult struct {
	Target            string           `json:",omitempty"`
	Type              string           `json:",omitempty"`
	Vulnerabilities   []trivyVuln      `json:",omitempty"`
	Misconfigurations []trivyMisconfig `json:",omitempty"`
}

type trivyVuln struct {
	VulnerabilityID  string `json:",omitempty"`
	PkgName          string `json:",omitempty"`
	InstalledVersion string `json:",omitempty"`
	FixedVersion     string `json:",omitempty"`
	Severity         string `json:",omitempty"`
	Title            string `json:",omitempty"`
	Description      string `json:",omitempty"`
	PrimaryURL       string `json:",omitempty"`
}

type trivyMisconfig struct {
	ID          string `json:",omitempty"`
	AVDID       string `json:",omitempty"`
	CheckID     string `json:",omitempty"`
	Title       string `json:",omitempty"`
	Message     string `json:",omitempty"`
	Description string `json:",omitempty"`
	Severity    string `json:",omitempty"`
	PrimaryURL  string `json:",omitempty"`
	Resolution  string `json:",omitempty"`
}

// trimReport cuts a Trivy report down to what the hub reads and keeps it under
// maxReportBytes, giving up long text first and then the lowest severities.
// CRITICAL and HIGH findings are never dropped. The second result names the
// severities that were given up (empty, not nil, when none were), so that the hub
// does not take their absence to mean they are fixed.
func trimReport(raw json.RawMessage) (json.RawMessage, []string, error) {
	var report trivyReport
	if err := json.Unmarshal(raw, &report); err != nil {
		return nil, nil, fmt.Errorf("parse trivy report: %w", err)
	}
	for i := range report.Results {
		r := &report.Results[i]
		for j := range r.Vulnerabilities {
			v := &r.Vulnerabilities[j]
			truncate(&v.Title, &v.Description)
		}
		for j := range r.Misconfigurations {
			m := &r.Misconfigurations[j]
			truncate(&m.Title, &m.Message, &m.Description, &m.Resolution)
		}
	}
	report.Results = slices.DeleteFunc(report.Results, noFindings)
	out, err := encodeReport(report)
	if err != nil || len(out) <= maxReportBytes {
		return out, []string{}, err
	}

	for _, r := range report.Results {
		for j := range r.Vulnerabilities {
			r.Vulnerabilities[j].Description = ""
		}
		for j := range r.Misconfigurations {
			r.Misconfigurations[j].Description = ""
			r.Misconfigurations[j].Resolution = ""
		}
	}

	dropped := map[string]int{}
	trimmed := []string{}
	for _, severities := range [][]string{{"LOW", "UNKNOWN"}, {"MEDIUM"}} {
		out, err = encodeReport(report)
		if err != nil || len(out) <= maxReportBytes {
			break
		}
		trimmed = append(trimmed, severities...)
		drop := func(severity string) bool {
			severity = strings.ToUpper(strings.TrimSpace(severity))
			// The hub reads a missing severity as unknown.
			if severity == "" {
				severity = "UNKNOWN"
			}
			if !slices.Contains(severities, severity) {
				return false
			}
			dropped[severity]++
			return true
		}
		for i := range report.Results {
			r := &report.Results[i]
			r.Vulnerabilities = slices.DeleteFunc(r.Vulnerabilities, func(v trivyVuln) bool { return drop(v.Severity) })
			r.Misconfigurations = slices.DeleteFunc(r.Misconfigurations, func(m trivyMisconfig) bool { return drop(m.Severity) })
		}
		report.Results = slices.DeleteFunc(report.Results, noFindings)
		out, err = encodeReport(report)
	}

	total := 0
	var counts []string
	for _, severity := range []string{"MEDIUM", "LOW", "UNKNOWN"} {
		if n := dropped[severity]; n > 0 {
			total += n
			counts = append(counts, fmt.Sprintf("%s %d", severity, n))
		}
	}
	if total > 0 {
		log.Printf("host posture: report over the upload budget, dropped %d findings (%s)", total, strings.Join(counts, ", "))
	}
	return out, trimmed, err
}

func noFindings(r trivyResult) bool {
	return len(r.Vulnerabilities) == 0 && len(r.Misconfigurations) == 0
}

// encodeReport measures the report as it is sent: json.Marshal escapes HTML
// characters, in the upload envelope too.
func encodeReport(report trivyReport) (json.RawMessage, error) {
	// The hub wants a list, not null.
	if report.Results == nil {
		report.Results = []trivyResult{}
	}
	return json.Marshal(report)
}

// truncate cuts each string to maxTextBytes without splitting a rune.
func truncate(fields ...*string) {
	for _, s := range fields {
		if len(*s) <= maxTextBytes {
			continue
		}
		n := maxTextBytes
		for n > 0 && !utf8.RuneStart((*s)[n]) {
			n--
		}
		*s = (*s)[:n]
	}
}
