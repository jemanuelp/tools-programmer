package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"

	"tools-programmer/internal/core"
)

const nativeReviewSchema = `
CREATE TABLE IF NOT EXISTS native_review_submissions (
  session TEXT NOT NULL, run TEXT NOT NULL, project TEXT NOT NULL REFERENCES projects(name),
  binding TEXT NOT NULL, reviewers TEXT NOT NULL, PRIMARY KEY(session,run)
);
CREATE TABLE IF NOT EXISTS native_review_results (
  session TEXT NOT NULL, run TEXT NOT NULL, reviewer TEXT NOT NULL, report TEXT NOT NULL,
  PRIMARY KEY(session,run,reviewer),
  FOREIGN KEY(session,run) REFERENCES native_review_submissions(session,run)
);
PRAGMA user_version=11;`

// A discovered association is the canonical owner/repo on a submission.
// It never becomes a registered project eligible for approval or managed routing.
const discoveredReviewSchema = `
CREATE TABLE IF NOT EXISTS discovered_review_submissions (
  session TEXT NOT NULL, run TEXT NOT NULL, project TEXT NOT NULL,
  binding TEXT NOT NULL, reviewers TEXT NOT NULL, PRIMARY KEY(session,run)
);
CREATE INDEX IF NOT EXISTS discovered_review_origin ON discovered_review_submissions(project,session,run);
CREATE TABLE IF NOT EXISTS discovered_review_results (
  session TEXT NOT NULL, run TEXT NOT NULL, reviewer TEXT NOT NULL, report TEXT NOT NULL,
  PRIMARY KEY(session,run,reviewer),
  FOREIGN KEY(session,run) REFERENCES discovered_review_submissions(session,run)
);
PRAGMA user_version=12;`

type NativeReviewHistory struct {
	db         *sql.DB
	discovered bool
}

func (s *Store) NativeReviewHistory(discovered bool) NativeReviewHistory {
	return NativeReviewHistory{db: s.DB, discovered: discovered}
}

func (h NativeReviewHistory) query(statement string) string {
	if h.discovered {
		return strings.ReplaceAll(statement, "native_review_", "discovered_review_")
	}
	return statement
}

func (h NativeReviewHistory) SchemaReady(ctx context.Context) (bool, error) {
	if !h.discovered {
		return true, nil
	}
	var version int
	err := h.db.QueryRowContext(ctx, "PRAGMA user_version").Scan(&version)
	return version >= 12, err
}

type NativeReviewResult struct {
	Reviewer string          `json:"reviewer"`
	Report   json.RawMessage `json:"report"`
}

// RequireNativeReviewSchema leaves a legacy database untouched. Other local
// commands can still use an existing v10 database without migration.
func (s *Store) RequireNativeReviewSchema(ctx context.Context) error {
	var version int
	if err := s.DB.QueryRowContext(ctx, "PRAGMA user_version").Scan(&version); err != nil {
		return err
	}
	if version < 11 {
		return core.Fail("native_review_storage", "native reviews require schema v11; migrate separately with project list")
	}
	return nil
}

// SubmitNativeReview claims the entire submission in one durable write. A lost
// response or repeated submission is not authority to start any reviewer.
func (h NativeReviewHistory) SubmitNativeReview(ctx context.Context, session, run, project, binding string, reviewers []string) (bool, error) {
	selected, err := json.Marshal(reviewers)
	if err != nil {
		return false, err
	}
	changed, err := h.db.ExecContext(ctx, h.query(`INSERT INTO native_review_submissions(session,run,project,binding,reviewers)
		VALUES(?,?,?,?,?) ON CONFLICT(session,run) DO NOTHING`), session, run, project, binding, string(selected))
	if err != nil {
		return false, err
	}
	if n, err := changed.RowsAffected(); n != 0 || err != nil {
		return n == 1, err
	}
	var priorBinding, priorReviewers string
	err = h.db.QueryRowContext(ctx, h.query(`SELECT binding,reviewers FROM native_review_submissions
		WHERE session=? AND run=?`), session, run).Scan(&priorBinding, &priorReviewers)
	if err == nil && (priorBinding != binding || priorReviewers != string(selected)) {
		err = core.Fail("native_review_conflict", "submission cannot change its revision or reviewers")
	}
	return false, err
}

// RecordNativeReview admits evidence only for the exact immutable submission.
// A second different result is a conflict, not a replacement.
func (h NativeReviewHistory) RecordNativeReview(ctx context.Context, session, run, binding, reviewer string, report json.RawMessage) (bool, error) {
	changed, err := h.db.ExecContext(ctx, h.query(`INSERT INTO native_review_results(session,run,reviewer,report)
		SELECT sub.session,sub.run,?,? FROM native_review_submissions sub
		WHERE sub.session=? AND sub.run=? AND sub.binding=?
		  AND EXISTS (SELECT 1 FROM json_each(sub.reviewers) WHERE value=?)
		ON CONFLICT(session,run,reviewer) DO NOTHING`), reviewer, string(report), session, run, binding, reviewer)
	if err != nil {
		return false, err
	}
	if n, err := changed.RowsAffected(); n != 0 || err != nil {
		return n == 1, err
	}
	var prior string
	err = h.db.QueryRowContext(ctx, h.query(`SELECT result.report FROM native_review_results result
		JOIN native_review_submissions sub USING(session,run)
		WHERE sub.session=? AND sub.run=? AND sub.binding=? AND result.reviewer=?`),
		session, run, binding, reviewer).Scan(&prior)
	if errors.Is(err, sql.ErrNoRows) || (err == nil && prior != string(report)) {
		err = core.Fail("native_review_evidence", "result conflicts with stored evidence or the exact submission")
	}
	return false, err
}

func (h NativeReviewHistory) ReadNativeReview(ctx context.Context, session, run, binding string) ([]string, []NativeReviewResult, error) {
	var selected string
	err := h.db.QueryRowContext(ctx, h.query(`SELECT reviewers FROM native_review_submissions
		WHERE session=? AND run=? AND binding=?`), session, run, binding).Scan(&selected)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil, core.Fail("native_review_not_found", "exact submission not found")
	}
	if err != nil {
		return nil, nil, err
	}
	var reviewers []string
	if err := json.Unmarshal([]byte(selected), &reviewers); err != nil {
		return nil, nil, err
	}
	rows, err := h.db.QueryContext(ctx, h.query(`SELECT reviewer,report FROM native_review_results
		WHERE session=? AND run=? ORDER BY reviewer`), session, run)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	results := []NativeReviewResult{}
	for rows.Next() {
		var r NativeReviewResult
		var report string
		if err := rows.Scan(&r.Reviewer, &report); err != nil {
			return nil, nil, err
		}
		r.Report = json.RawMessage(report)
		results = append(results, r)
	}
	return reviewers, results, rows.Err()
}

func (h NativeReviewHistory) ListNativeReviewBindings(ctx context.Context, session, repository string) ([]json.RawMessage, error) {
	query := `SELECT binding FROM native_review_submissions WHERE session=?`
	args := []any{session}
	if h.discovered {
		query += ` AND project=?`
		args = append(args, repository)
	}
	rows, err := h.db.QueryContext(ctx, h.query(query+` ORDER BY run`), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []json.RawMessage{}
	for rows.Next() {
		var binding string
		if err := rows.Scan(&binding); err != nil {
			return nil, err
		}
		result = append(result, json.RawMessage(binding))
	}
	return result, rows.Err()
}
