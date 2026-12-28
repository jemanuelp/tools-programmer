package reviewonboarding

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"time"
)

const maxMessage = 16 << 10

type ProjectInput struct {
	Project string `json:"project" jsonschema:"An onboarding project explicitly configured by the helper operator"`
}

type PlanInput struct {
	ID string `json:"plan_id" jsonschema:"Exact identifier returned by plan_review_project"`
}

// Backend runs only the three bounded operations exposed over the local socket.
type Backend interface {
	Plan(context.Context, string) (Plan, error)
	Apply(context.Context, string) (Status, error)
	Status(context.Context, string) (Status, error)
}

func decodeOne(reader io.Reader, value any) error {
	data, err := io.ReadAll(io.LimitReader(reader, maxMessage+1))
	if err != nil || len(data) > maxMessage {
		return errors.New("invalid onboarding message size")
	}
	d := json.NewDecoder(bytes.NewReader(data))
	d.DisallowUnknownFields()
	if d.Decode(value) != nil || d.Decode(new(any)) != io.EOF {
		return errors.New("invalid onboarding message")
	}
	return nil
}

// Handler is for a separately permissioned local Unix socket. It has no
// approval or generic command route, even when the helper has those abilities.
func Handler(backend Backend) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.RawQuery != "" || r.Header.Get("Content-Type") != "application/json" {
			http.Error(w, "unsupported onboarding request", http.StatusBadRequest)
			return
		}
		var result any
		var err error
		switch r.URL.Path {
		case "/review-onboarding/v1/plan":
			var input ProjectInput
			if decodeOne(r.Body, &input) != nil {
				http.Error(w, "invalid onboarding request", http.StatusBadRequest)
				return
			}
			result, err = backend.Plan(r.Context(), input.Project)
		case "/review-onboarding/v1/apply", "/review-onboarding/v1/status":
			var input PlanInput
			if decodeOne(r.Body, &input) != nil || !planID.MatchString(input.ID) {
				http.Error(w, "invalid onboarding request", http.StatusBadRequest)
				return
			}
			if r.URL.Path == "/review-onboarding/v1/apply" {
				result, err = backend.Apply(r.Context(), input.ID)
			} else {
				result, err = backend.Status(r.Context(), input.ID)
			}
		default:
			http.NotFound(w, r)
			return
		}
		if err != nil {
			http.Error(w, "onboarding operation unavailable; check status", http.StatusConflict)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(result)
	})
}

type Client struct{ http *http.Client }

// NewClient cannot start or configure a helper. The socket is pinned by local
// process configuration, and never supplied as a tool argument.
func NewClient(socket string) (*Client, error) {
	if !filepath.IsAbs(socket) || filepath.Clean(socket) != socket {
		return nil, errors.New("expected an absolute clean onboarding socket")
	}
	info, err := os.Lstat(socket)
	if err != nil || info.Mode()&os.ModeSocket == 0 {
		return nil, errors.New("onboarding helper socket unavailable")
	}
	return &Client{http: &http.Client{
		Timeout: 45 * time.Second,
		Transport: &http.Transport{DisableKeepAlives: true, DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			info, err := os.Lstat(socket)
			if err != nil || info.Mode()&os.ModeSocket == 0 {
				return nil, errors.New("onboarding helper socket unavailable")
			}
			return (&net.Dialer{}).DialContext(ctx, "unix", socket)
		}},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}, nil
}

func (c *Client) call(ctx context.Context, operation string, input, output any) error {
	data, err := json.Marshal(input)
	if err != nil {
		return err
	}
	r, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://localhost/review-onboarding/v1/"+operation, bytes.NewReader(data))
	if err != nil {
		return err
	}
	r.Header.Set("Content-Type", "application/json")
	response, err := c.http.Do(r)
	if err != nil {
		return errors.New("onboarding helper unavailable; check status before retrying")
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK || decodeOne(response.Body, output) != nil {
		return errors.New("onboarding operation not confirmed; check status before retrying")
	}
	return nil
}

func (c *Client) Plan(ctx context.Context, project string) (Plan, error) {
	var plan Plan
	if err := c.call(ctx, "plan", ProjectInput{Project: project}, &plan); err != nil {
		return Plan{}, err
	}
	if plan.Binding.Project != project || !planID.MatchString(plan.ID) || !validBinding(plan.Binding) {
		return Plan{}, errors.New("onboarding helper returned a mismatched plan")
	}
	return plan, nil
}
func (c *Client) transition(ctx context.Context, operation, id string) (Status, error) {
	var status Status
	if !planID.MatchString(id) {
		return status, errors.New("invalid onboarding plan ID")
	}
	if err := c.call(ctx, operation, PlanInput{ID: id}, &status); err != nil {
		return Status{}, err
	}
	switch status.State {
	case "approval_required", "approved", "applying", "uncertain", "complete":
	default:
		return Status{}, errors.New("onboarding helper returned an invalid state")
	}
	if status.ID != id || (status.Verified && status.State != "complete") {
		return Status{}, errors.New("onboarding helper returned a mismatched status")
	}
	return status, nil
}
func (c *Client) Apply(ctx context.Context, id string) (Status, error) {
	return c.transition(ctx, "apply", id)
}
func (c *Client) Status(ctx context.Context, id string) (Status, error) {
	return c.transition(ctx, "status", id)
}
