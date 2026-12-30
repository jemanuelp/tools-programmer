package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"

	"tools-programmer/internal/core"
	"tools-programmer/internal/store"
)

func TestNativeReviewPersistsOnlyExactSelectedEvidence(t *testing.T) {
	path := filepath.Join(t.TempDir(), "private", "reviews.db")
	db, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.AddProject(core.Project{Name: "demo", Repo: "github.com/owner/repo",
		ExpectedGitHub: "reviewer", GitName: "Reviewer", GitEmail: "reviewer@example.com"})
	db.Close()
	if err != nil {
		t.Fatal(err)
	}
	base, head := strings.Repeat("a", 40), strings.Repeat("b", 40)
	key := map[string]any{"session": "ses_origin", "run": "frm_submit", "project": "demo", "pr": 1,
		"issue": "owner/repo#2", "effective_base_sha": base, "candidate_sha": head, "criteria_revision": "r1"}
	call := func(action string, input map[string]any, ok bool, expectedError ...string) map[string]any {
		t.Helper()
		b, err := json.Marshal(input)
		if err != nil {
			t.Fatal(err)
		}
		var out bytes.Buffer
		code := RunWithIO(context.Background(), []string{"--db", path, "review", "native", action},
			io.NopCloser(bytes.NewReader(b)), &out, io.Discard, nil)
		if (code == 0) != ok {
			t.Fatalf("%s: exit=%d output=%s", action, code, &out)
		}
		var envelope struct {
			Data  map[string]any
			Error *core.Error
		}
		if err := json.Unmarshal(out.Bytes(), &envelope); err != nil {
			t.Fatal(err)
		}
		if len(expectedError) != 0 && (envelope.Error == nil || envelope.Error.Code != expectedError[0]) {
			t.Fatalf("expected %s, got %s", expectedError[0], &out)
		}
		return envelope.Data
	}
	selection := map[string]any{"binding": key, "reviewers": []string{"reliability"}}
	assertSingleNativeInsert(t, path, "native", "submit", selection)
	call("submit", map[string]any{"binding": key, "reviewers": []string{"risk"}}, false)
	report := map[string]any{"version": 1, "project": "demo", "pr": 1, "issue": "owner/repo#2",
		"effective_base_sha": base, "candidate_sha": head, "criteria_revision": "r1",
		"criteria": []map[string]any{{"id": "C1", "status": "met", "evidence": []string{"synthetic log"}}}}
	result := map[string]any{"binding": key, "reviewer": "reliability", "report": report}
	for _, tc := range []struct{ field, value string }{
		{"session", "ses_control"}, {"run", "frm_other"},
		{"effective_base_sha", strings.Repeat("c", 40)}, {"criteria_revision", "r2"},
		{"candidate_sha", strings.Repeat("d", 40)},
	} {
		t.Run(tc.field, func(t *testing.T) {
			original := key[tc.field]
			key[tc.field] = tc.value
			defer func() { key[tc.field] = original }()
			call("record", result, false)
		})
	}
	report["criteria_revision"] = "r2"
	call("record", result, false, "native_review_report_rejected")
	report["criteria_revision"] = "r1"
	report["version"] = 2
	call("record", result, false, "native_review_report_rejected")
	report["version"] = 1
	result["reviewer"] = "risk"
	call("record", result, false)
	result["reviewer"] = "reliability"
	if got := call("read", map[string]any{"binding": key}, true)["results"].([]any); len(got) != 0 {
		t.Fatalf("rejected reports changed state: %v", got)
	}
	assertSingleNativeInsert(t, path, "native", "record", result)
	report["criteria"] = []map[string]any{{"id": "C1", "status": "unmet", "evidence": []string{"different log"}}}
	call("record", result, false)
	got := call("read", map[string]any{"binding": key}, true)["results"].([]any)
	if len(got) != 1 || got[0].(map[string]any)["reviewer"] != "reliability" {
		t.Fatalf("unexpected readback: %v", got)
	}
	resultReport := got[0].(map[string]any)["report"].(map[string]any)
	if status := resultReport["criteria"].([]any)[0].(map[string]any)["status"]; status != "met" {
		t.Fatalf("conflicting report replaced original status: %s", status)
	}
}

func assertSingleNativeInsert(t *testing.T, path, mode, action string, input any) {
	t.Helper()
	payload, err := json.Marshal(input)
	if err != nil {
		t.Fatal(err)
	}
	const attempts = 12
	var wait sync.WaitGroup
	replies := make(chan bool, attempts)
	for range attempts {
		wait.Go(func() {
			var out bytes.Buffer
			code := RunWithIO(context.Background(), []string{"--db", path, "review", mode, action},
				io.NopCloser(bytes.NewReader(payload)), &out, io.Discard, nil)
			var reply struct{ Data struct{ Inserted bool } }
			if code != 0 || json.Unmarshal(out.Bytes(), &reply) != nil {
				t.Errorf("%s exit=%d output=%s", action, code, &out)
				return
			}
			replies <- reply.Data.Inserted
		})
	}
	wait.Wait()
	close(replies)
	inserted := 0
	for value := range replies {
		if value {
			inserted++
		}
	}
	if inserted != 1 {
		t.Fatalf("%s: expected one durable insertion, got %d", action, inserted)
	}
}

func TestDiscoveredReviewMigratesOnSubmitAndIsolatesRepositoryAndSession(t *testing.T) {
	path := filepath.Join(t.TempDir(), "private", "history.db")
	db, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.AddProject(core.Project{Name: "managed", Repo: "github.com/one/shared",
		ExpectedGitHub: "reviewer", GitName: "Reviewer", GitEmail: "reviewer@example.com"})
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.DB.Exec(`DROP TABLE discovered_review_results; DROP TABLE discovered_review_submissions; PRAGMA user_version=11`)
	db.Close()
	if err != nil {
		t.Fatal(err)
	}

	call := func(mode, action string, input any, wantError string) json.RawMessage {
		t.Helper()
		payload, err := json.Marshal(input)
		if err != nil {
			t.Fatal(err)
		}
		var out bytes.Buffer
		code := RunWithIO(context.Background(), []string{"--db", path, "review", mode, action},
			io.NopCloser(bytes.NewReader(payload)), &out, io.Discard, nil)
		var reply struct {
			Data  json.RawMessage
			Error *core.Error
		}
		if err := json.Unmarshal(out.Bytes(), &reply); err != nil {
			t.Fatal(err)
		}
		if wantError == "" && code != 0 || wantError != "" && (code == 0 || reply.Error == nil || reply.Error.Code != wantError) {
			t.Fatalf("%s/%s: expected %q, got %s", mode, action, wantError, &out)
		}
		return reply.Data
	}
	list := func(repository, session string) []nativeReviewBinding {
		t.Helper()
		var result []nativeReviewBinding
		if err := json.Unmarshal(call("discovered", "list", map[string]any{
			"repository": repository, "session": session,
		}, ""), &result); err != nil {
			t.Fatal(err)
		}
		return result
	}
	const origin = "ses_Origin"
	makeBinding := func(repo, session, run string) nativeReviewBinding {
		return nativeReviewBinding{
			Session: session, Run: run, Issue: repo + "#2", CriteriaRevision: "fixture",
			reportRange: reportRange{Project: repo, PR: 83, Base: strings.Repeat("a", 40), Candidate: strings.Repeat("b", 40)},
			Required:    &[]string{"review/issue-fit", "review/risk"},
		}
	}
	a := makeBinding("one/shared", origin, "frm_A")
	b := makeBinding("two/shared", origin, "frm_B")
	c := makeBinding(a.Project, "ses_Other", "frm_C")
	managed := makeBinding(a.Project, origin, "frm_Managed")
	managed.Project = "managed"
	managed.Required = nil
	call("native", "submit", map[string]any{"binding": managed, "reviewers": []string{"review/risk"}}, "")
	if entries := list(a.Project, origin); len(entries) != 0 {
		t.Fatalf("legacy database listed invented reviews: %v", entries)
	}
	call("discovered", "submit", map[string]any{
		"repository": b.Project, "binding": a, "reviewers": []string{"review/issue-fit"},
	}, "invalid_input")
	missingSnapshot := a
	missingSnapshot.Required = nil
	call("discovered", "submit", map[string]any{
		"repository": a.Project, "binding": missingSnapshot, "reviewers": []string{"review/issue-fit"},
	}, "invalid_input")
	db, err = store.OpenReadOnly(path)
	if err != nil {
		t.Fatal(err)
	}
	var version int
	err = db.DB.QueryRow("PRAGMA user_version").Scan(&version)
	db.Close()
	if err != nil || version != 11 {
		t.Fatalf("list or rejected submit migrated history: version=%d error=%v", version, err)
	}
	for _, binding := range []nativeReviewBinding{a, b, c} {
		selection := map[string]any{
			"repository": binding.Project, "binding": binding, "reviewers": []string{"review/issue-fit"},
		}
		assertSingleNativeInsert(t, path, "discovered", "submit", selection)
		report := reviewReport{Version: 1, reportRange: binding.reportRange, Issue: binding.Issue,
			CriteriaRevision: binding.CriteriaRevision, Criteria: []criterion{{ID: "C1", Status: "met", Evidence: []string{binding.Run}}}}
		call("discovered", "record", map[string]any{
			"repository": binding.Project, "binding": binding, "reviewer": "review/issue-fit", "report": report,
		}, "")
		raw := call("discovered", "read", map[string]any{"repository": binding.Project, "binding": binding}, "")
		var result struct {
			Binding nativeReviewBinding
			Results []struct{ Report reviewReport }
		}
		if err := json.Unmarshal(raw, &result); err != nil || !reflect.DeepEqual(result.Binding, binding) ||
			len(result.Results) != 1 || len(result.Results[0].Report.Criteria) != 1 ||
			len(result.Results[0].Report.Criteria[0].Evidence) != 1 || result.Results[0].Report.Criteria[0].Evidence[0] != binding.Run {
			t.Fatalf("read did not return the exact binding result: %s", raw)
		}
	}
	for _, want := range []nativeReviewBinding{a, b, c} {
		if got := list(want.Project, want.Session); len(got) != 1 || !reflect.DeepEqual(got[0], want) {
			t.Fatalf("wrong recovery scope for %s/%s: %v", want.Project, want.Session, got)
		}
	}
	changedSnapshot := a
	changedSnapshot.Required = &[]string{"review/issue-fit"}
	call("discovered", "submit", map[string]any{
		"repository": a.Project, "binding": changedSnapshot, "reviewers": []string{"review/issue-fit"},
	}, "native_review_conflict")
	call("discovered", "read", map[string]any{"repository": a.Project, "binding": b}, "invalid_input")
	raw := call("native", "list", map[string]any{"session": origin}, "")
	var managedBindings []nativeReviewBinding
	if err := json.Unmarshal(raw, &managedBindings); err != nil || len(managedBindings) != 1 || managedBindings[0] != managed {
		t.Fatalf("managed history changed or saw discovered bindings: %s", raw)
	}
	db, err = store.OpenReadOnly(path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var projectCount int
	if err := db.DB.QueryRow("SELECT count(*) FROM projects WHERE name='managed' OR name LIKE '%/%'").Scan(&projectCount); err != nil || projectCount != 1 {
		t.Fatalf("discovery changed registered projects: count=%d error=%v", projectCount, err)
	}
}

func TestV10ReviewReadCompatibility(t *testing.T) {
	path := filepath.Join(t.TempDir(), "private", "state.db")
	db, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.AddProject(core.Project{Name: "demo", Repo: "owner/repo",
		ExpectedGitHub: "reviewer", GitName: "Reviewer", GitEmail: "reviewer@example.com"})
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.DB.Exec(`DROP TABLE native_review_results;
		DROP TABLE native_review_submissions; PRAGMA user_version=10;`)
	db.Close()
	if err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{
		{"project", "checkouts", "--project", "demo"},
		{"review", "report", "list", "--project", "demo", "--pr", "1",
			"--base", strings.Repeat("a", 40), "--candidate", strings.Repeat("b", 40)},
	} {
		var out bytes.Buffer
		code := RunWithIO(context.Background(), append([]string{"--db", path}, args...),
			io.NopCloser(strings.NewReader("")), &out, io.Discard, nil)
		if code != 0 || !bytes.Contains(out.Bytes(), []byte(`"data": []`)) {
			t.Errorf("%v regressed: exit=%d %s", args, code, &out)
		}
	}
	db, err = store.OpenReadOnly(path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var version int
	if err := db.DB.QueryRow("PRAGMA user_version").Scan(&version); err != nil || version != 10 {
		t.Fatalf("read-only commands migrated the database: version=%d err=%v", version, err)
	}
}
