package mcpinstall

import "testing"

func TestInstalledReviewEntryRequiresOneExactLegacyPath(t *testing.T) {
	const old = "/private/old/review-chat-shared-plugin"
	for _, input := range []string{
		`{"plugins":["other"]}`,
		`{"plugins":["/private/legacy/review-chat-shared-plugin"]}`,
		`{"plugins":["` + old + `","` + old + `"]}`,
		`{"plugins":["` + old + `","/private/native/review-opencode-owned-plugin"]}`,
	} {
		if _, _, err := installedReviewEntry([]byte(input), old); err == nil {
			t.Errorf("ambiguous or absent entry accepted: %s", input)
		}
	}
	source := `{"plugins":[{"package":"` + old + `","options":{"socketPath":"/private/review.sock"}},"other"]}`
	start, end, err := installedReviewEntry([]byte(source), old)
	if err != nil || source[start:end] != `{"package":"`+old+`","options":{"socketPath":"/private/review.sock"}}` {
		t.Fatalf("wrong replacement span: %d..%d (%v)", start, end, err)
	}
}
