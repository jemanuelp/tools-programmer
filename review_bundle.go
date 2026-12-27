package toolsprogrammer

import "embed"

//go:embed integrations/opencode/review-chat-mcp.mjs integrations/opencode/review-chat-shared.mjs integrations/opencode/review-chat-shared-plugin/index.mjs integrations/opencode/review-chat-shared-plugin/package.json
var SharedReviewFiles embed.FS

//go:embed integrations/opencode/review-opencode-owned-plugin/index.mjs integrations/opencode/review-opencode-owned-plugin/package.json integrations/opencode/review-opencode-owned.mjs integrations/opencode/review-opencode-entry.mjs integrations/opencode/review-chat-shared.mjs integrations/opencode/review-chat-mcp.mjs integrations/opencode/review-chat-resolver.mjs integrations/opencode/review-github-cli.mjs integrations/opencode/review-command.mjs integrations/opencode/review-dispatch.mjs integrations/opencode/review-profiles.mjs integrations/opencode/review-pack.json integrations/opencode/review-terminal.mjs integrations/opencode/review-results.mjs
//go:embed integrations/opencode/review-opencode-owned-plugin/tui.mjs integrations/opencode/review-opencode-owned-plugin/form-sync.mjs
var OpenCodeReviewFiles embed.FS
