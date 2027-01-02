package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"regexp"
	"slices"
	"strings"

	"tools-programmer/internal/core"
	"tools-programmer/internal/store"
)

type nativeReviewBinding struct {
	reportRange
	Session          string    `json:"session"`
	Run              string    `json:"run"`
	Issue            string    `json:"issue"`
	CriteriaRevision string    `json:"criteria_revision"`
	Required         *[]string `json:"required_reviewers,omitempty"`
}

type nativeReviewRequest struct {
	Binding    nativeReviewBinding `json:"binding"`
	Session    string              `json:"session"`
	Repository string              `json:"repository"`
	Reviewers  []string            `json:"reviewers"`
	Reviewer   string              `json:"reviewer"`
	Report     json.RawMessage     `json:"report"`
}

var nativeSessionID = regexp.MustCompile(`^ses_[A-Za-z0-9]{1,120}$`)
var nativeRunID = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)
var nativeReviewerID = regexp.MustCompile(`^[A-Za-z0-9_-]+(/[A-Za-z0-9_-]+)*$`)
var discoveredRepository = regexp.MustCompile(`^[a-z0-9-]{1,39}/[a-z0-9_.-]{1,100}$`)

func runNativeReview(ctx context.Context, path string, args []string, input io.Reader) (any, error) {
	return runNativeReviewHistory(ctx, path, args, input, false)
}

func runNativeReviewHistory(ctx context.Context, path string, args []string, input io.Reader, discovered bool) (any, error) {
	if len(args) != 1 || !slices.Contains([]string{"submit", "record", "read", "list"}, args[0]) {
		return nil, core.Fail("invalid_input", "expected review native submit, record, read or list")
	}
	const limit = (1 << 20) + 4096
	data, err := io.ReadAll(io.LimitReader(input, limit+1))
	if err != nil || len(data) > limit {
		return nil, core.Fail("invalid_input", "native review request is too large or unreadable")
	}
	var req nativeReviewRequest
	d := json.NewDecoder(bytes.NewReader(data))
	d.DisallowUnknownFields()
	if d.Decode(&req) != nil || d.Decode(new(any)) != io.EOF {
		return nil, core.Fail("invalid_input", "expected one native review request")
	}
	if err := checkReportFields(json.NewDecoder(bytes.NewReader(data))); err != nil {
		return nil, err
	}
	b := req.Binding
	projectLimit := 128
	if discovered {
		projectLimit = 140
		owner, name, _ := strings.Cut(req.Repository, "/")
		if !discoveredRepository.MatchString(req.Repository) || strings.HasPrefix(owner, "-") ||
			strings.HasSuffix(owner, "-") || name == "." || name == ".." ||
			(args[0] != "list" && (b.Project != req.Repository || !strings.HasPrefix(b.Issue, req.Repository+"#"))) {
			return nil, core.Fail("invalid_input", "native review must belong to the discovered repository")
		}
	} else if req.Repository != "" {
		return nil, core.Fail("invalid_input", "managed storage does not accept a discovered repository")
	}
	validReviewer := func(id string) bool { return len(id) <= 128 && nativeReviewerID.MatchString(id) }
	if args[0] == "list" {
		if !nativeSessionID.MatchString(req.Session) || b != (nativeReviewBinding{}) ||
			req.Reviewers != nil || req.Reviewer != "" || req.Report != nil {
			return nil, core.Fail("invalid_input", "expected only the originating session")
		}
	} else if req.Session != "" || !nativeSessionID.MatchString(b.Session) || !nativeRunID.MatchString(b.Run) ||
		b.Project == "" || len(b.Project) > projectLimit || b.PR < 1 || !reportIssue.MatchString(b.Issue) ||
		!core.ValidSHA(b.Base) || !core.ValidSHA(b.Candidate) ||
		len(b.CriteriaRevision) > 256 || strings.TrimSpace(b.CriteriaRevision) == "" {
		return nil, core.Fail("invalid_input", "invalid native review binding")
	}
	if discovered && args[0] != "list" {
		if b.Required == nil || len(*b.Required) == 0 || len(*b.Required) > 32 {
			return nil, core.Fail("invalid_input", "expected a snapshot of required reviewers")
		}
		for i, reviewer := range *b.Required {
			if !validReviewer(reviewer) || (i > 0 && (*b.Required)[i-1] >= reviewer) {
				return nil, core.Fail("invalid_input", "invalid, unordered or duplicate required reviewer")
			}
		}
	} else if b.Required != nil {
		return nil, core.Fail("invalid_input", "managed storage does not accept a discovery reviewer snapshot")
	}
	var report json.RawMessage
	switch args[0] {
	case "submit":
		if len(req.Reviewers) < 1 || len(req.Reviewers) > 32 || req.Report != nil || req.Reviewer != "" {
			return nil, core.Fail("invalid_input", "expected only a binding and 1–32 selected reviewers")
		}
		slices.Sort(req.Reviewers)
		for i, reviewer := range req.Reviewers {
			if !validReviewer(reviewer) || (i > 0 && req.Reviewers[i-1] == reviewer) {
				return nil, core.Fail("invalid_input", "invalid or duplicate reviewer")
			}
		}
	case "record":
		if req.Reviewers != nil || !validReviewer(req.Reviewer) {
			return nil, core.Fail("invalid_input", "expected only a binding, reviewer and structured report")
		}
		parsed, err := parseReviewReport(bytes.NewReader(req.Report), b.reportRange, b.Issue)
		if err != nil || parsed.CriteriaRevision != b.CriteriaRevision {
			return nil, core.Fail("native_review_report_rejected", "report does not satisfy native review validation")
		}
		report, err = json.Marshal(parsed)
		if err != nil {
			return nil, err
		}
	case "read":
		if req.Reviewers != nil || req.Report != nil || req.Reviewer != "" {
			return nil, core.Fail("invalid_input", "expected only a binding")
		}
	}
	binding, err := json.Marshal(b)
	if err != nil {
		return nil, err
	}
	if path == "" {
		path, err = store.DefaultPath()
		if err != nil {
			return nil, err
		}
	}
	if discovered && args[0] == "list" {
		if _, err := os.Lstat(path); os.IsNotExist(err) {
			return []json.RawMessage{}, nil
		}
	}
	open := store.OpenExisting
	if args[0] == "read" || args[0] == "list" {
		open = store.OpenReadOnly
	} else if discovered && args[0] == "submit" {
		// Only a confirmed submission may initialize the local discovery schema.
		open = store.Open
	}
	db, err := open(path)
	if err != nil {
		return nil, err
	}
	defer db.Close()
	history := db.NativeReviewHistory(discovered)
	if ready, err := history.SchemaReady(ctx); err != nil {
		return nil, err
	} else if !ready {
		if args[0] == "list" {
			return []json.RawMessage{}, nil
		}
		return nil, core.Fail("native_review_not_found", "no discovered review history exists")
	}
	if err := db.RequireNativeReviewSchema(ctx); err != nil {
		return nil, err
	}
	switch args[0] {
	case "list":
		return history.ListNativeReviewBindings(ctx, req.Session, req.Repository)
	case "submit":
		inserted, err := history.SubmitNativeReview(ctx, b.Session, b.Run, b.Project, string(binding), req.Reviewers)
		return map[string]bool{"inserted": inserted}, err
	case "record":
		inserted, err := history.RecordNativeReview(ctx, b.Session, b.Run, string(binding), req.Reviewer, report)
		return map[string]bool{"inserted": inserted}, err
	default:
		reviewers, results, err := history.ReadNativeReview(ctx, b.Session, b.Run, string(binding))
		return map[string]any{"binding": b, "reviewers": reviewers, "results": results}, err
	}
}
