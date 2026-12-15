package cli

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

type backendPreview struct {
	Address       string   `json:"address"`
	Ready         bool     `json:"preflight_passed"`
	Changed       bool     `json:"changed"`
	Database      string   `json:"database"`
	BackupRoot    string   `json:"backup_root"`
	Destinations  []string `json:"destinations"`
	Blockers      []string `json:"blockers"`
	CutoverSteps  []string `json:"cutover_steps"`
	RollbackSteps []string `json:"rollback_steps"`
	backupHandle  *os.File
}

func backendPaths() (backendPreview, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return backendPreview{}, err
	}
	config, err := os.UserConfigDir()
	if err != nil {
		return backendPreview{}, err
	}
	data := os.Getenv("XDG_DATA_HOME")
	if data == "" {
		data = filepath.Join(home, ".local", "share")
	}
	if !filepath.IsAbs(home) || !filepath.IsAbs(config) || !filepath.IsAbs(data) {
		return backendPreview{}, fmt.Errorf("backend preflight requires absolute home and XDG paths")
	}
	units := filepath.Join(config, "systemd", "user")
	r := backendPreview{
		Address: "127.0.0.1:4096", Database: filepath.Join(data, "opencode", "opencode.db"),
		Destinations: []string{
			filepath.Join(units, "opencode-stable.service"),
			filepath.Join(units, "openchamber.service.d", "90-stable-backend.conf"),
			filepath.Join(config, "opencode-stable"),
		},
		Blockers: []string{},
		CutoverSteps: []string{
			"Stop OpenChamber and verify all database writers are stopped.",
			"Create and verify a fresh private SQLite backup.",
			"Start authenticated OpenCode on loopback and verify the original session and all message IDs.",
			"Reconnect OpenChamber and check it uses the stable backend.",
		},
		RollbackSteps: []string{
			"Stop OpenChamber and the stable backend.",
			"Withdraw only the migration-owned drop-in and restart the previous OpenChamber service.",
			"Do not restore SQLite automatically.",
		},
	}
	return r, nil
}

func previewBackend(ctx context.Context) (backendPreview, error) {
	return previewBackendAt(ctx, "", false)
}

func previewBackendAt(ctx context.Context, backupDir string, privileged bool) (backendPreview, error) {
	r, err := backendPaths()
	if err != nil {
		return r, err
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return r, err
	}
	r.BackupRoot = home
	spacePath := home
	if backupDir != "" {
		r.BackupRoot = backupDir
		spacePath = backupDir
		if target, err := openExternalBackendBackup(backupDir, r.Database); err != nil {
			r.Blockers = append(r.Blockers, err.Error())
		} else {
			defer target.Close()
			spacePath = backendBackupFDPath(target)
		}
	}
	for _, dest := range r.Destinations {
		if _, err := os.Lstat(dest); !errors.Is(err, os.ErrNotExist) {
			r.Blockers = append(r.Blockers, "Destination exists or cannot be checked: "+dest)
		}
	}
	if info, err := os.Stat(filepath.Join(home, ".opencode", "bin", "opencode")); err != nil ||
		!info.Mode().IsRegular() || info.Mode().Perm()&0o111 == 0 {
		r.Blockers = append(r.Blockers, "Expected OpenCode executable not found.")
	}
	if err := backendBackupSpace(r.Database, spacePath); err != nil {
		r.Blockers = append(r.Blockers, err.Error())
	}
	read := func(program string, args ...string) (string, error) {
		bounded, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		out, err := exec.CommandContext(bounded, program, args...).Output()
		return strings.TrimSpace(string(out)), err
	}
	if output, err := read("ss", "-ltnH", "sport = :4096"); err != nil {
		r.Blockers = append(r.Blockers, "Cannot verify port 4096.")
	} else if output != "" {
		r.Blockers = append(r.Blockers, "Port 4096 is already in use.")
	}
	if output, err := read("systemctl", "--user", "show", "openchamber.service", "-p", "ActiveState", "--value"); err != nil || output != "active" {
		r.Blockers = append(r.Blockers, "OpenChamber user service is not confirmed active.")
	}
	r.Blockers = append(r.Blockers, backendPrerequisiteBlockers(ctx, privileged)...)
	if info, err := os.Lstat(r.Database); err == nil && info.Mode().IsRegular() {
		if _, err := backendDatabaseInspector(privileged)(ctx, r.Database); err != nil {
			r.Blockers = append(r.Blockers, err.Error())
		}
	}
	r.Ready = len(r.Blockers) == 0
	return r, nil
}
