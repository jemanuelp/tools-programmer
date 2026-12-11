package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"tools-programmer/internal/store"
)

func TestReviewReportRejectsInvalidInputWithoutCreatingStorage(t *testing.T) {
	base, head := strings.Repeat("a", 40), strings.Repeat("b", 40)
	valid := `{"version":1,"project":"p","pr":1,"issue":"owner/repo#2","effective_base_sha":"` + base + `","candidate_sha":"` + head + `","criteria_revision":"v1","criteria":[{"id":"C1","status":"met","evidence":["log"],"checks":[{"name":"test","outcome":"passed"}]}]}`
	for _, tc := range []struct{ name, old, replacement, message string }{
		{"version", `"version":1`, `"version":2`, "expected one version 1"},
		{"truncated", `}]}`, `}`, "expected one version 1"},
		{"project", `"project":"p"`, `"project":"q"`, "identity does not match"},
		{"PR", `"pr":1`, `"pr":2`, "identity does not match"},
		{"issue", `"issue":"owner/repo#2"`, `"issue":"owner/repo#3"`, "identity does not match"},
		{"base", base, head, "identity does not match"},
		{"candidate", head, base, "identity does not match"},
		{"duplicate candidate", `"candidate_sha":"` + head + `"`, `"candidate_sha":"` + base + `","candidate_sha":"` + head + `"`, "duplicate or noncanonical JSON field"},
		{"duplicate status", `"status":"met"`, `"status":"unmet","status":"met"`, "duplicate or noncanonical JSON field"},
		{"case alias", `"status":"met"`, `"STATUS":"unmet","status":"met"`, "duplicate or noncanonical JSON field"},
		{"evidence", `["log"]`, `[]`, "met criterion requires evidence"},
		{"skipped", `"passed"`, `"skipped"`, "met criterion cannot cite a nonpassing check"},
		{"unavailable", `"passed"`, `"unavailable"`, "met criterion cannot cite a nonpassing check"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "private", "review.db")
			input := strings.Replace(valid, tc.old, tc.replacement, 1)
			var out bytes.Buffer
			code := RunWithIO(context.Background(), []string{"--db", path, "review", "report", "import", "--project", "p", "--pr", "1", "--issue", "owner/repo#2", "--base", base, "--candidate", head}, io.NopCloser(strings.NewReader(input)), &out, io.Discard, nil)
			if code != 1 || !strings.Contains(out.String(), tc.message) {
				t.Fatalf("code=%d output=%s", code, &out)
			}
			if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("invalid import opened storage: %v", err)
			}
		})
	}
}

func TestReviewReportExactHistoryAndLegacyVerdict(t *testing.T) {
	path := filepath.Join(t.TempDir(), "private", "review.db")
	db, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	base, head, next := strings.Repeat("a", 40), strings.Repeat("b", 40), strings.Repeat("c", 40)
	_, err = db.DB.Exec(removeRepositoryBinding+`DROP TABLE review_reports; PRAGMA user_version=8;
		INSERT INTO projects(name,repo,path,allow_no_checks,created_at) VALUES('p','github.com/owner/repo','/legacy',0,'legacy');
		INSERT INTO project_checkouts(project,path) VALUES('p','/parallel');
		INSERT INTO local_reviews(project,pr,sha,reviewer,method,outcome,summary,evidence,recorded_at)
		VALUES('p',1,?,'reviewer','manual','approved','summary','legacy evidence','legacy');`, head)
	db.Close()
	if err != nil {
		t.Fatal(err)
	}
	call := func(action, base, candidate, revision string, wantSuccess bool) json.RawMessage {
		t.Helper()
		r := reviewReport{reportRange: reportRange{"p", 1, base, candidate}, Version: 1, Issue: "owner/repo#2",
			CriteriaRevision: revision, Criteria: []criterion{{ID: "C1", Status: "met", Evidence: []string{"test output"}}}}
		body, err := json.Marshal(r)
		if err != nil {
			t.Fatal(err)
		}
		args := []string{"--db", path, "review", "report", action, "--project", "p", "--pr", "1", "--base", base, "--candidate", candidate}
		if action == "import" {
			args = append(args, "--issue", r.Issue)
		}
		var out bytes.Buffer
		code := RunWithIO(context.Background(), args, io.NopCloser(bytes.NewReader(body)), &out, io.Discard, nil)
		if (code == 0) != wantSuccess {
			t.Fatalf("code=%d output=%s", code, &out)
		}
		var envelope struct{ Data json.RawMessage }
		if err := json.Unmarshal(out.Bytes(), &envelope); err != nil {
			t.Fatal(err)
		}
		return envelope.Data
	}
	call("import", base, head, "original", true)
	call("import", next, head, "new base", true)
	call("import", base, next, "new candidate", true)
	call("import", base, head, "", false)
	for _, c := range []struct{ base, head, revision string }{{base, head, "original"}, {next, head, "new base"}, {base, next, "new candidate"}} {
		data := call("list", c.base, c.head, "", true)
		var results []store.StoredReport
		if err := json.Unmarshal(data, &results); err != nil || len(results) != 1 {
			t.Fatalf("unexpected history: %s (%v)", data, err)
		}
		var r reviewReport
		if err := json.Unmarshal(results[0].Report, &r); err != nil || r.CriteriaRevision != c.revision || r.Base != c.base || r.Candidate != c.head {
			t.Fatalf("unexpected report: %s (%v)", results[0].Report, err)
		}
	}
	db, err = store.OpenReadOnly(path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var checkout string
	if err := db.DB.QueryRow(`SELECT path FROM project_checkouts WHERE project='p'`).Scan(&checkout); err != nil || checkout != "/parallel" {
		t.Fatalf("authorized checkout changed: %q (%v)", checkout, err)
	}
	reviews, err := db.Reviews("p", 1)
	if err != nil || len(reviews) != 1 || reviews[0].Evidence != "legacy evidence" {
		t.Fatalf("legacy history changed: %+v (%v)", reviews, err)
	}
	for sha, want := range map[string]bool{head: true, next: false} {
		if got, err := db.Approved("p", 1, sha); err != nil || got != want {
			t.Fatalf("unexpected approval verdict: %v (%v)", got, err)
		}
	}
}
