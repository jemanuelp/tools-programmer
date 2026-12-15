//go:build !linux

package cli

import (
	"context"
	"io"

	"tools-programmer/internal/core"
)

func runBackend(context.Context, string, []string, io.Reader, io.Writer) (any, error) {
	return nil, core.Fail("invalid_input", "stable backend management is supported only on Linux")
}
