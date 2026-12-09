package store

import (
	"context"
	"encoding/json"

	"tools-programmer/internal/core"
)

type StoredReport struct {
	ID         int64           `json:"id"`
	ImportedAt string          `json:"imported_at"`
	Report     json.RawMessage `json:"report"`
}

func (s *Store) InsertReviewReport(ctx context.Context, project string, pr int, base, candidate string, report json.RawMessage) (StoredReport, error) {
	r := StoredReport{ImportedAt: core.Now(), Report: report}
	err := s.DB.QueryRowContext(ctx, `INSERT INTO review_reports
		(project,pr,effective_base_sha,candidate_sha,payload,imported_at) VALUES(?,?,?,?,?,?) RETURNING id`,
		project, pr, base, candidate, string(report), r.ImportedAt).Scan(&r.ID)
	return r, err
}

func (s *Store) ReviewReports(ctx context.Context, project string, pr int, base, candidate string) ([]StoredReport, error) {
	rows, err := s.DB.QueryContext(ctx, `SELECT id,imported_at,payload FROM review_reports
		WHERE project=? AND pr=? AND effective_base_sha=? AND candidate_sha=? ORDER BY id`, project, pr, base, candidate)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []StoredReport{}
	for rows.Next() {
		var r StoredReport
		var payload string
		if err := rows.Scan(&r.ID, &r.ImportedAt, &payload); err != nil {
			return nil, err
		}
		r.Report = json.RawMessage(payload)
		out = append(out, r)
	}
	return out, rows.Err()
}
