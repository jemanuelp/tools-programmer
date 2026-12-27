package mcpserver

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

var reviewSession = regexp.MustCompile(`^ses_[a-zA-Z0-9]{1,120}$`)

// ServeChatReview serves one session fixed by the local host at process launch.
// This endpoint grants no authority beyond access to the configured Unix socket.
func ServeChatReview(ctx context.Context, in io.ReadCloser, out io.WriteCloser, socket, session string) error {
	return serveChatReview(ctx, in, out, socket, session, false)
}

// ServeReviewStorage exposes only storage tools for the trusted local host.
// It is deliberately separate from the general MCP and legacy dispatch.
func ServeReviewStorage(ctx context.Context, in io.ReadCloser, out io.WriteCloser, socket, session string) error {
	return serveChatReview(ctx, in, out, socket, session, true)
}

func serveChatReview(ctx context.Context, in io.ReadCloser, out io.WriteCloser, socket, session string, storage bool) error {
	if !filepath.IsAbs(socket) || !reviewSession.MatchString(session) {
		return errors.New("invalid local review socket or session")
	}
	stat, err := os.Lstat(socket)
	if err != nil || stat.Mode()&os.ModeSocket == 0 {
		return errors.New("shared review socket unavailable")
	}
	transport := &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", socket)
	}}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	call := func(ctx context.Context, path string, args map[string]any, timeout time.Duration) (json.RawMessage, error) {
		ctx, cancel := context.WithTimeout(ctx, timeout)
		defer cancel()
		args["session"] = session
		body, _ := json.Marshal(args)
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://localhost"+path, bytes.NewReader(body))
		if err != nil {
			return nil, errors.New("could not prepare local review request")
		}
		req.Header.Set("Content-Type", "application/json")
		res, err := client.Do(req)
		if err != nil {
			return nil, errors.New("shared review service unavailable")
		}
		defer res.Body.Close()
		limit := int64(256 << 10)
		if storage {
			limit = 2 << 20
		}
		if res.StatusCode != http.StatusOK {
			if storage && path == "/storage/record" && res.StatusCode == http.StatusUnprocessableEntity {
				var failure struct{ Reason string }
				b, err := io.ReadAll(io.LimitReader(res.Body, 1025))
				if err == nil && len(b) <= 1024 && json.Unmarshal(b, &failure) == nil &&
					failure.Reason == "native_review_report_rejected" {
					return json.Marshal(map[string]string{"status": "record_rejected", "reason": failure.Reason})
				}
			}
			if path == "/prepare" && res.StatusCode == http.StatusConflict {
				// Rebuild only the recognized diagnostic; never forward arbitrary socket error text.
				var failure struct {
					Reason string
					Issue  int
				}
				b, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
				if err == nil && int64(len(b)) <= limit && json.Unmarshal(b, &failure) == nil &&
					failure.Reason == "missing_acceptance_criteria" && failure.Issue >= 1 && failure.Issue <= 2147483647 {
					return json.Marshal(map[string]any{
						"status": "preparation_unavailable",
						"reason": failure.Reason,
						"issue":  failure.Issue,
						"message": fmt.Sprintf("Add an Acceptance criteria heading and at least one list item to issue #%d, then retry.",
							failure.Issue),
					})
				}
			}
			return nil, errors.New("shared review request unavailable")
		}
		b, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
		var reply struct{ Status string }
		if err != nil || int64(len(b)) > limit || json.Unmarshal(b, &reply) != nil || reply.Status == "" {
			return nil, errors.New("invalid shared review response")
		}
		return b, nil
	}
	s := mcp.NewServer(&mcp.Implementation{Name: "tools-programmer-chat-review", Version: "1"}, nil)
	type prepareInput struct {
		PR int `json:"pr"`
	}
	writeResult := func(b json.RawMessage, err error) (*mcp.CallToolResult, any, error) {
		if err != nil {
			return nil, nil, err
		}
		return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: string(b)}}}, nil, nil
	}
	if storage {
		type request struct {
			Payload map[string]any `json:"payload"`
		}
		for _, action := range []string{"submit", "record", "read", "list"} {
			mcp.AddTool(s, &mcp.Tool{Name: "review_storage_" + action, Description: "Persist or read session-bound native review evidence."},
				func(ctx context.Context, _ *mcp.CallToolRequest, input request) (*mcp.CallToolResult, any, error) {
					if input.Payload == nil {
						return nil, nil, errors.New("expected native review storage payload")
					}
					return writeResult(call(ctx, "/storage/"+action, map[string]any{"payload": input.Payload}, 8*time.Second))
				})
		}
		return s.Run(ctx, &mcp.IOTransport{Reader: in, Writer: out})
	}
	mcp.AddTool(s, &mcp.Tool{Name: "review_prepare", Description: "Prepare a PR review and show the reviewer selector. Browser approval is required by default. When automatic dispatch is enabled, submitting the selection starts the selected reviewers."},
		func(ctx context.Context, _ *mcp.CallToolRequest, in prepareInput) (*mcp.CallToolResult, any, error) {
			if in.PR < 1 || in.PR > 2147483647 {
				return nil, nil, errors.New("invalid PR number")
			}
			return writeResult(call(ctx, "/prepare", map[string]any{"pr": in.PR}, 150*time.Second))
		})
	mcp.AddTool(s, &mcp.Tool{Name: "review_status", Description: "Read status for the originating chat."},
		func(ctx context.Context, _ *mcp.CallToolRequest, _ struct{}) (*mcp.CallToolResult, any, error) {
			return writeResult(call(ctx, "/status", map[string]any{}, 5*time.Second))
		})
	return s.Run(ctx, &mcp.IOTransport{Reader: in, Writer: out})
}
