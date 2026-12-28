package mcpinstall

import (
	"bytes"
	"testing"
)

func TestAppendReviewProjectPreservesJSONCAndRejectsConflicts(t *testing.T) {
	source := []byte("{\n  // keep all unrelated settings\n  \"plugins\": [{\"package\":\"/plugin\",\"options\":{\"installedEntry\":true,\"projects\":[{\"project\":\"alpha\",\"checkout\":\"/alpha\",\"repository\":\"lab/alpha\",\"storageSocket\":\"/alpha.sock\"},]}}],\n  \"other\": true,\n}\n")
	b := ReviewClientBinding{Project: "beta", Checkout: "/beta", Repository: "lab/beta", StorageSocket: "/beta.sock"}
	next, err := AppendReviewProject(source, "/plugin", b)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(next, []byte("// keep all unrelated settings")) || !bytes.Contains(next, []byte("\"other\": true,")) ||
		!bytes.Contains(next, []byte(`"project":"alpha"`)) || !bytes.Contains(next, []byte(`"project":"beta"`)) {
		t.Fatalf("existing configuration not preserved: %s", next)
	}
	for _, changed := range []ReviewClientBinding{
		b,
		{Project: "other", Checkout: "/beta", Repository: "lab/other", StorageSocket: "/other.sock"},
		{Project: "other", Checkout: "/other", Repository: "LAB/BETA", StorageSocket: "/other.sock"},
		{Project: "other", Checkout: "/other", Repository: "lab/other", StorageSocket: "/beta.sock"},
	} {
		if _, err := AppendReviewProject(next, "/plugin", changed); err == nil {
			t.Fatalf("accepted conflict: %+v", changed)
		}
	}
}
