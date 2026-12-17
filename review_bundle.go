package toolsprogrammer

import "embed"

//go:embed integrations/opencode/review-chat-mcp.mjs integrations/opencode/review-chat-shared.mjs integrations/opencode/review-chat-shared-plugin/index.mjs integrations/opencode/review-chat-shared-plugin/package.json
var SharedReviewFiles embed.FS
