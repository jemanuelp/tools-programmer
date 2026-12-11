package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"io"
	"regexp"
	"strings"

	"tools-programmer/internal/core"
	"tools-programmer/internal/store"
)

type reportRange struct {
	Project   string `json:"project"`
	PR        int    `json:"pr"`
	Base      string `json:"effective_base_sha"`
	Candidate string `json:"candidate_sha"`
}

type reviewReport struct {
	reportRange
	Version          int         `json:"version"`
	Issue            string      `json:"issue"`
	CriteriaRevision string      `json:"criteria_revision"`
	Criteria         []criterion `json:"criteria"`
}

type criterion struct {
	ID       string   `json:"id"`
	Status   string   `json:"status"`
	Evidence []string `json:"evidence"`
	Checks   []struct {
		Name    string `json:"name"`
		Outcome string `json:"outcome"`
	} `json:"checks"`
}

var reportIssue = regexp.MustCompile(`^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+#[1-9][0-9]*$`)
var reportField = regexp.MustCompile(`^[a-z][a-z0-9_]*$`)

// Check decoded member names before trusting the struct decoder's last value.
// All v1 field names are lowercase ASCII; reject case-insensitive aliases.
func checkReportFields(d *json.Decoder) error {
	token, err := d.Token()
	if err != nil {
		return err
	}
	switch token {
	case json.Delim('{'):
		seen := make(map[string]bool)
		for d.More() {
			token, err := d.Token()
			if err != nil {
				return err
			}
			key, ok := token.(string)
			if !ok || !reportField.MatchString(key) || seen[key] {
				return core.Fail("invalid_input", "duplicate or noncanonical JSON field")
			}
			seen[key] = true
			if err := checkReportFields(d); err != nil {
				return err
			}
		}
	case json.Delim('['):
		for d.More() {
			if err := checkReportFields(d); err != nil {
				return err
			}
		}
	default:
		return nil
	}
	_, err = d.Token()
	return err
}

func parseReviewReport(in io.Reader, scope reportRange, issue string) (reviewReport, error) {
	var r reviewReport
	const maxSize = 1 << 20
	b, err := io.ReadAll(io.LimitReader(in, maxSize+1))
	if err != nil || len(b) > maxSize {
		return r, core.Fail("invalid_input", "report must be readable and at most 1 MiB")
	}
	d := json.NewDecoder(bytes.NewReader(b))
	d.DisallowUnknownFields()
	if d.Decode(&r) != nil || d.Decode(new(any)) != io.EOF || r.Version != 1 {
		return r, core.Fail("invalid_input", "expected one version 1 review report")
	}
	if err := checkReportFields(json.NewDecoder(bytes.NewReader(b))); err != nil {
		return r, err
	}
	if r.reportRange != scope || r.Issue != issue {
		return r, core.Fail("invalid_input", "report identity does not match requested identity")
	}
	if strings.TrimSpace(r.CriteriaRevision) == "" || len(r.Criteria) == 0 {
		return r, core.Fail("invalid_input", "criteria revision and criteria are required")
	}
	seen := make(map[string]bool)
	for _, c := range r.Criteria {
		id := strings.TrimSpace(c.ID)
		if id == "" || seen[id] {
			return r, core.Fail("invalid_input", "criterion IDs must be nonempty and unique")
		}
		seen[id] = true
		switch c.Status {
		case "met", "unmet", "unverified", "not_applicable":
		default:
			return r, core.Fail("invalid_input", "invalid criterion status")
		}
		if c.Status == "met" && len(c.Evidence) == 0 {
			return r, core.Fail("invalid_input", "met criterion requires evidence")
		}
		for _, ref := range c.Evidence {
			if strings.TrimSpace(ref) == "" {
				return r, core.Fail("invalid_input", "evidence references must be nonempty")
			}
		}
		for _, check := range c.Checks {
			if strings.TrimSpace(check.Name) == "" {
				return r, core.Fail("invalid_input", "check name is required")
			}
			switch check.Outcome {
			case "passed", "failed", "skipped", "unavailable":
			default:
				return r, core.Fail("invalid_input", "invalid check outcome")
			}
			if c.Status == "met" && check.Outcome != "passed" {
				return r, core.Fail("invalid_input", "met criterion cannot cite a nonpassing check")
			}
		}
	}
	return r, nil
}

func runReviewReport(ctx context.Context, path string, args []string, in io.Reader) (any, error) {
	if len(args) == 0 || (args[0] != "import" && args[0] != "list") {
		return nil, core.Fail("invalid_input", "expected review report import or list")
	}
	importing := args[0] == "import"
	f := flag.NewFlagSet(args[0], flag.ContinueOnError)
	f.SetOutput(io.Discard)
	var scope reportRange
	var issue string
	f.StringVar(&scope.Project, "project", "", "registered project")
	f.IntVar(&scope.PR, "pr", 0, "PR number")
	f.StringVar(&scope.Base, "base", "", "effective base SHA")
	f.StringVar(&scope.Candidate, "candidate", "", "candidate SHA")
	if importing {
		f.StringVar(&issue, "issue", "", "canonical issue reference")
	}
	if f.Parse(args[1:]) != nil || f.NArg() != 0 || strings.TrimSpace(scope.Project) == "" || scope.PR < 1 ||
		!core.ValidSHA(scope.Base) || !core.ValidSHA(scope.Candidate) || (importing && !reportIssue.MatchString(issue)) {
		return nil, core.Fail("invalid_input", "invalid review report identity or flags; use --help")
	}
	var payload []byte
	var err error
	if importing {
		r, err := parseReviewReport(in, scope, issue)
		if err != nil {
			return nil, err
		}
		payload, err = json.Marshal(r)
		if err != nil {
			return nil, err
		}
	}
	if path == "" {
		path, err = store.DefaultPath()
		if err != nil {
			return nil, err
		}
	}
	open := store.OpenReadOnly
	if importing {
		open = store.Open
	}
	db, err := open(path)
	if err != nil {
		return nil, err
	}
	defer db.Close()
	if _, err := db.Project(scope.Project); err != nil {
		return nil, err
	}
	if importing {
		return db.InsertReviewReport(ctx, scope.Project, scope.PR, scope.Base, scope.Candidate, payload)
	}
	return db.ReviewReports(ctx, scope.Project, scope.PR, scope.Base, scope.Candidate)
}
