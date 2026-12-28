package mcpserver

import (
	"context"
	"errors"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"tools-programmer/internal/reviewonboarding"
)

func addReviewOnboarding(s *mcp.Server, backend reviewonboarding.Backend) {
	addOnboardingTool(s, "plan_review_project",
		"Read the exact onboarding plan for a project already configured by the helper operator. Does not approve, write, or start a review.",
		true, func(ctx context.Context, in reviewonboarding.ProjectInput) (reviewonboarding.Plan, error) {
			return backend.Plan(ctx, in.Project)
		})
	addOnboardingTool(s, "apply_review_project",
		"Apply an exact plan approved separately by the local helper operator. Does not grant approval or start a review. After an uncertain response, read review_project_status rather than submitting again.",
		false, func(ctx context.Context, in reviewonboarding.PlanInput) (reviewonboarding.Status, error) {
			return backend.Apply(ctx, in.ID)
		})
	addOnboardingTool(s, "review_project_status",
		"Read the durable onboarding status and check completed service and configuration readiness without writing or starting a review.",
		true, func(ctx context.Context, in reviewonboarding.PlanInput) (reviewonboarding.Status, error) {
			return backend.Status(ctx, in.ID)
		})
}

func addOnboardingTool[In, Out any](s *mcp.Server, name, description string, readOnly bool, call func(context.Context, In) (Out, error)) {
	no := false
	destructive := !readOnly
	mcp.AddTool(s, &mcp.Tool{
		Name: name, Description: description,
		Annotations: &mcp.ToolAnnotations{
			ReadOnlyHint: readOnly, IdempotentHint: readOnly, DestructiveHint: &destructive, OpenWorldHint: &no,
		},
	}, func(ctx context.Context, _ *mcp.CallToolRequest, in In) (*mcp.CallToolResult, output, error) {
		if err := ctx.Err(); err != nil {
			return nil, output{}, errors.New("onboarding request canceled")
		}
		result, err := call(ctx, in)
		if err != nil {
			return nil, output{}, errors.New("onboarding operation not confirmed; check plan status and helper authorization")
		}
		return nil, output{Data: result}, nil
	})
}
