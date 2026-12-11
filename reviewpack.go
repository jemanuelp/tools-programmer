package toolsprogrammer

import _ "embed"

//go:embed integrations/opencode/review-pack.json
var reviewPack []byte

func ReviewPack() []byte { return append([]byte(nil), reviewPack...) }
