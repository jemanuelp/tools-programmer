package lab

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
)

func TestDependencyPinsAgreeWithBuildRecipe(t *testing.T) {
	b, err := os.ReadFile("../../lab/versions.json")
	if err != nil {
		t.Fatal(err)
	}
	var versions map[string]any
	if json.Unmarshal(b, &versions) != nil {
		t.Fatal("versions schema")
	}
	b, err = os.ReadFile("../../lab/Dockerfile")
	if err != nil {
		t.Fatal(err)
	}
	recipe := string(b)
	for _, key := range []string{"ubuntu", "ubuntu_snapshot", "bootstrap_ca_url", "bootstrap_ca_sha256", "go_sha256", "node_sha256", "opencode_sha256"} {
		v, ok := versions[key].(string)
		if !ok || !strings.Contains(recipe, v) {
			t.Fatal("pin mismatch", key)
		}
	}
	b, err = os.ReadFile("../../lab/package-lock.json")
	if err != nil {
		t.Fatal(err)
	}
	var lock struct {
		Packages map[string]struct{ Version, Resolved, Integrity string }
	}
	if json.Unmarshal(b, &lock) != nil {
		t.Fatal("lock schema")
	}
	for name, p := range lock.Packages {
		if name == "" {
			continue
		}
		if !strings.HasPrefix(p.Resolved, "https://registry.npmjs.org/") || !strings.HasPrefix(p.Integrity, "sha512-") {
			t.Fatal("unlocked dependency", name)
		}
	}
	if lock.Packages["node_modules/@opencode-ai/plugin"].Version != "1.18.30" || lock.Packages["node_modules/@opencode-ai/sdk"].Version != "1.18.30" {
		t.Fatal("plugin/SDK baseline mismatch")
	}
}
func TestMissingPluginPreflightDoesNotInstall(t *testing.T) {
	root := t.TempDir()
	if pluginReady(root) == nil {
		t.Fatal("missing dependencies accepted")
	}
	entries, err := os.ReadDir(root)
	if err != nil || len(entries) != 0 {
		t.Fatal("preflight mutated fixture", err)
	}
}

func TestVerifiedTrustBootstrapPrecedesHTTPSAPT(t *testing.T) {
	b, err := os.ReadFile("../../lab/Dockerfile")
	if err != nil {
		t.Fatal(err)
	}
	recipe := string(b)
	bootstrap := strings.Index(recipe, "ADD --checksum=sha256:")
	apt := strings.Index(recipe, "apt-get")
	if bootstrap < 0 || apt < bootstrap {
		t.Fatal("APT runs before verified trust exists")
	}
	for _, required := range []string{"https://curl.se/ca/cacert-2026-08-13.pem", "https://snapshot.ubuntu.com/ubuntu/20260910T000000Z", "signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg", "Acquire::https::CaInfo=/etc/ssl/certs/ca-certificates.crt"} {
		if !strings.Contains(recipe, required) {
			t.Fatal("missing trust boundary", required)
		}
	}
	for _, forbidden := range []string{"http://snapshot", "Verify-Peer", "VerifyPeer", "--allow-unauthenticated", "trusted=yes", "curl -k"} {
		if strings.Contains(recipe, forbidden) {
			t.Fatal("verification weakened", forbidden)
		}
	}
}

func TestAPTPreparationRequiresCompleteMainIndexes(t *testing.T) {
	b, err := os.ReadFile("../../lab/Dockerfile")
	if err != nil {
		t.Fatal(err)
	}
	recipe := string(b)
	const snapshot = "https://snapshot.ubuntu.com/ubuntu/20260910T000000Z"
	for _, suite := range []string{"noble", "noble-updates", "noble-security"} {
		if !strings.Contains(recipe, snapshot+" "+suite+" main'") {
			t.Errorf("%s does not use only the pinned main component", suite)
		}
	}
	if strings.Contains(recipe, " main universe") {
		t.Error("APT still downloads the unused universe indexes")
	}
	update := strings.Index(recipe, "-o APT::Update::Error-Mode=any update &&")
	install := strings.Index(recipe, "install -y --no-install-recommends ca-certificates curl xz-utils git")
	if update < 0 || install < 0 || update > install {
		t.Error("APT install is not gated on a complete index refresh")
	}
}

func TestOfflineAPTStageKeepsBundleAndSignatureChecks(t *testing.T) {
	b, err := os.ReadFile("../../lab/Dockerfile")
	if err != nil {
		t.Fatal(err)
	}
	recipe := string(b)
	tail, ok := strings.CutPrefix(recipe, "ARG LAB_APT_STAGE=lab-apt-online\n")
	if !ok {
		t.Fatal("the default build must use online APT")
	}
	_, start, ok := strings.Cut(tail, "FROM lab-base AS lab-apt-offline\n")
	if !ok {
		t.Fatal("missing offline APT stage from the pinned base")
	}
	stage, _, ok := strings.Cut(start, "\nFROM ${LAB_APT_STAGE} AS lab")
	if !ok || strings.Contains(stage, "https://") {
		t.Fatal("offline APT stage must not use a remote package source")
	}
	digest := strings.Index(stage, aptBundleSHA256+" /mnt/lab-apt/snapshot.tar.gz | sha256sum -c -")
	extract := strings.Index(stage, "tar -xzf /mnt/lab-apt/snapshot.tar.gz")
	if digest < 0 || extract < 0 || digest > extract {
		t.Fatal("bundle digest must be checked before extraction")
	}
	if strings.Count(stage, "signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg") != 3 ||
		!strings.Contains(stage, "APT::Update::Error-Mode=any") {
		t.Fatal("offline APT must verify all three signed indices before installation")
	}
}

func TestCATrustPathsHaveSeparateDirectoryAndFileModes(t *testing.T) {
	b, err := os.ReadFile("../../lab/Dockerfile")
	if err != nil {
		t.Fatal(err)
	}
	recipe := string(b)
	add := strings.Index(recipe, "ADD --checksum=")
	dirs := strings.Index(recipe, "chmod 0755 /etc/ssl /etc/ssl/certs")
	apt := strings.Index(recipe, "apt-get")
	if add < 0 || dirs < add || apt < dirs {
		t.Fatal("CA directories are not made traversable before APT")
	}
	line := strings.SplitN(recipe[add:], "\n", 2)[0]
	if !strings.Contains(line, "--chmod=0644") {
		t.Fatal("CA file read mode is not explicit")
	}
}

func TestImageBuildUsesAbsoluteAdministratorExecutable(t *testing.T) {
	b, err := os.ReadFile("../../lab/Dockerfile")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(b), "/usr/sbin/useradd --uid 10001") {
		t.Fatal("useradd depends on a PATH that omits /usr/sbin")
	}
}
