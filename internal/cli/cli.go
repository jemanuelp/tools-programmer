package cli

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"

	"tools-programmer/internal/core"
	"tools-programmer/internal/github"
	"tools-programmer/internal/gitidentity"
	"tools-programmer/internal/mcpinstall"
	"tools-programmer/internal/mcpserver"
	"tools-programmer/internal/reviewonboarding"
	"tools-programmer/internal/service"
	"tools-programmer/internal/skillsync"
	"tools-programmer/internal/store"
)

const help = `tools-programmer — local technical review history and explicit GitHub approvals

Usage: tools-programmer [--db PATH] COMMAND SUBCOMMAND [FLAGS]

issue           add|observe|link|propose|confirm|outcome|summary (use issue summary --help)
activity record normalized local runtime event on stdin (no raw payloads)

skill sync      opencode (install/update bundled skill; no database or gh)
integration sync opencode (publish owned plugin bundle and JSONC entry; no dependencies or state)
integration prepare-review INPUT OUTPUT PLUGIN_DIR SOCKET (write a separate V2 config candidate)
integration prepare-review-opencode INPUT OUTPUT STAGING LEGACY_PLUGIN CHECKOUT PROJECT REPOSITORY STORAGE_SOCKET
integration stage-review-plugin DIRECTORY (stage the embedded selector in an existing private directory)
integration start-review-service (enable and start the provisioned system unit)
integration info (read embedded capability/build/bundle identity; no installation or database)
sync            opencode|opencode-v2 [--opencode-bin ABSOLUTE_PATH]
                (bounded installed-host preflight, then skill/integration/MCP setup; V2 bundle pending #61)
mcp serve       [--enable-project-registration] [--enable-issue-estimates] [--enable-issue-outcomes] [--review-onboarding-socket PATH] (stdio MCP; existing database)
review-onboarding serve (--manifest PATH | --registry PATH)
review-onboarding approve (--manifest PATH | --registry PATH) --plan-id ID
mcp install     opencode (register this executable; no database open or gh)
project add     --name NAME --repo [HOST/]OWNER/REPO --github-login LOGIN --git-name NAME --git-email EMAIL [--path DIR] [--allow-no-checks]
project bind    --project NAME --repo [HOST/]OWNER/REPO --github-login LOGIN --git-name NAME --git-email EMAIL
project rebind-checkout --project NAME --path DIR (absolute target; binds its local repository and linked worktrees)
project authorize-checkout --project NAME --path DIR --authorized (add a checkout without replacing others)
project checkouts --project NAME (read-only authorized checkout listing)
project revoke-checkout --project NAME --path DIR --authorized (remove an additional or legacy activity checkout)
project update-git-identity --project NAME --git-name NAME --git-email EMAIL --path DIR --authorized
project origin  --project NAME --repo [HOST/]OWNER/REPO --origin-url URL (explicit association; never changes Git origin)
project check   --project NAME (read-only effective Git author/committer in current checkout)
project list
pr sync         --project NAME --prs 1,2
pr list         --project NAME
review record   --project NAME --pr N --sha FULL_SHA --reviewer NAME --method METHOD
                --outcome approved|changes_requested|incomplete [--summary TEXT] [--evidence TEXT]
review list     --project NAME [--pr N]
review report import --project NAME --pr N --base FULL_SHA --candidate FULL_SHA --issue OWNER/REPO#N
                     Reads a versioned report from stdin.
review report list   --project NAME --pr N --base FULL_SHA --candidate FULL_SHA
review native submit|record|read|list   Read one OpenCode review request as JSON from stdin
review discovered submit|record|read|list  Store or recover a repository-scoped OpenCode review
agents install v1fintech [--preview | --replace]
backend install --preview [--backup-dir PATH] [--sudo-lsof]
backend install --session ID --directory PATH [--backup-dir PATH] [--sudo-lsof] (Linux; interactive)
backend uninstall (Linux; interactive)
approval plan   --project NAME --prs 1,2
approval show   --id PLAN_ID
approval apply  --id PLAN_ID
approval reconcile --id PLAN_ID

--help and --version do not open a database. Each subcommand accepts --help.
Skill sync overwrites the two bundled files in ~/.config/opencode/skills/tools-programmer;
other files are preserved. Keep the binary on PATH and restart OpenCode after sync.
Database: --db, then TOOLS_PROGRAMMER_DB, then $XDG_STATE_HOME/tools-programmer/history.db
(fallback ~/.local/state/tools-programmer/history.db). Parent directory must be private.
Results and errors are JSON, except mcp serve uses the MCP protocol on stdout.
MCP installation pins absolute executable/database paths; restart OpenCode after install.
Local commands never invoke gh.
Planning is read-only on GitHub. Only explicit approval apply may publish APPROVE reviews.
Unknown writes require read-only reconciliation; never retry them blindly.
Identity updates validate the actual target origin and effective author AND committer twice.
Changed tuples append private local audit history and permanently stale prior plans; validated
same-tuple requests return a no_op receipt without rewriting policy/history. Raw Git diagnostics
are suppressed. --authorized records explicit native consent provenance, not a human actor.
Invalid tuples, wrong origin, either identity mismatch or stale validation reject without
policy/change-audit mutation. Atomic audit failures roll back the tuple change.
Checkout rebinding remains separate; always run project check before an authorized commit.
`

type envelope struct {
	Data  any         `json:"data,omitempty"`
	Error *core.Error `json:"error,omitempty"`
}

func Run(ctx context.Context, args []string, out io.Writer, runner github.Runner) int {
	return RunWithIO(ctx, args, os.Stdin, out, os.Stderr, runner)
}

// RunWithIO keeps the MCP protocol and diagnostics on separate streams.
func RunWithIO(ctx context.Context, args []string, in io.ReadCloser, out, stderr io.Writer, runner github.Runner) int {
	resultOut := out
	emit := func(data any, err error) int {
		e := envelope{Data: data}
		code := 0
		if err != nil {
			var typed *core.Error
			if !errors.As(err, &typed) {
				typed = &core.Error{Code: "internal_error", Message: "operation failed; verify database path, permissions, and storage availability"}
			}
			e.Error = typed
			code = 1
		}
		enc := json.NewEncoder(resultOut)
		enc.SetIndent("", "  ")
		if enc.Encode(e) != nil {
			return 1
		}
		return code
	}
	global := flag.NewFlagSet("tools-programmer", flag.ContinueOnError)
	global.SetOutput(io.Discard)
	dbPath := global.String("db", "", "database path")
	version := global.Bool("version", false, "print version")
	if err := global.Parse(args); errors.Is(err, flag.ErrHelp) {
		fmt.Fprint(out, help)
		return 0
	} else if err != nil {
		return emit(nil, core.Fail("invalid_input", "invalid global flags; use --help"))
	}
	if *version {
		if len(global.Args()) != 0 {
			return emit(nil, core.Fail("invalid_input", "--version accepts no command"))
		}
		return emit(core.BuildVersion(), nil)
	}
	remaining := global.Args()
	if len(remaining) < 2 {
		if len(remaining) == 0 {
			fmt.Fprint(out, help)
			return 0
		}
		return emit(nil, core.Fail("invalid_input", "expected command and subcommand; use --help"))
	}
	command := remaining[0] + " " + remaining[1]
	if command == "review-onboarding serve" || command == "review-onboarding approve" {
		if len(remaining) == 3 && (remaining[2] == "--help" || remaining[2] == "-h") {
			fmt.Fprintln(out, "review-onboarding serve (--manifest PATH | --registry PATH)\nreview-onboarding approve (--manifest PATH | --registry PATH) --plan-id ID")
			return 0
		}
		data, err := runReviewHelper(ctx, remaining[1], remaining[2:])
		return emit(data, err)
	}
	if command == "backend install" || command == "backend uninstall" {
		if len(remaining) == 3 && (remaining[2] == "--help" || remaining[2] == "-h") {
			fmt.Fprintln(out, "backend install --preview [--backup-dir PATH] [--sudo-lsof]\nbackend install --session ID --directory PATH [--backup-dir PATH] [--sudo-lsof]\nbackend uninstall")
			return 0
		}
		result, err := runBackend(ctx, command, remaining[2:], in, stderr)
		return emit(result, err)
	}
	if command == "integration stage-review-plugin" {
		if len(remaining) == 3 && (remaining[2] == "--help" || remaining[2] == "-h") {
			fmt.Fprintln(out, "integration stage-review-plugin DIRECTORY")
			return 0
		}
		if len(remaining) != 3 {
			return emit(nil, core.Fail("invalid_input", "expected integration stage-review-plugin DIRECTORY"))
		}
		pkg, err := mcpinstall.StageSharedReviewPlugin(remaining[2])
		if err != nil {
			return emit(nil, err)
		}
		return emit(map[string]string{"plugin": pkg}, nil)
	}
	if command == "integration start-review-service" {
		if len(remaining) == 3 && (remaining[2] == "--help" || remaining[2] == "-h") {
			fmt.Fprintln(out, "integration start-review-service (enable and start the provisioned system unit)")
			return 0
		}
		if len(remaining) != 2 {
			return emit(nil, core.Fail("invalid_input", "integration start-review-service takes no arguments"))
		}
		if err := mcpinstall.StartSharedReviewService(ctx); err != nil {
			return emit(nil, err)
		}
		return emit(map[string]string{"service": "tools-review.service", "state": "enabled and active"}, nil)
	}
	if command == "mcp chat-review" || command == "mcp review-storage" {
		resultOut = stderr
		if len(remaining) != 4 {
			return emit(nil, core.Fail("invalid_input", "expected "+command+" SOCKET SESSION"))
		}
		serve := mcpserver.ServeChatReview
		if command == "mcp review-storage" {
			serve = mcpserver.ServeReviewStorage
		}
		if err := serve(ctx, in, protocolWriter{out}, remaining[2], remaining[3]); err != nil && ctx.Err() == nil {
			return emit(nil, core.Fail("review_unavailable", "local review MCP unavailable"))
		}
		return 0
	}
	if command == "integration prepare-review" {
		if len(remaining) == 3 && (remaining[2] == "--help" || remaining[2] == "-h") {
			fmt.Fprintln(out, "integration prepare-review INPUT OUTPUT PLUGIN_DIR SOCKET")
			return 0
		}
		if len(remaining) != 6 {
			return emit(nil, core.Fail("invalid_input", "expected integration prepare-review INPUT OUTPUT PLUGIN_DIR SOCKET"))
		}
		if err := mcpinstall.PrepareSharedReviewConfig(remaining[2], remaining[3], remaining[4], remaining[5]); err != nil {
			return emit(nil, err)
		}
		return emit(map[string]string{"candidate": remaining[3]}, nil)
	}
	if command == "integration prepare-review-opencode" {
		if len(remaining) == 3 && (remaining[2] == "--help" || remaining[2] == "-h") {
			fmt.Fprintln(out, "integration prepare-review-opencode INPUT OUTPUT STAGING LEGACY_PLUGIN CHECKOUT PROJECT REPOSITORY STORAGE_SOCKET")
			return 0
		}
		if len(remaining) != 10 {
			return emit(nil, core.Fail("invalid_input", "expected eight arguments for integration prepare-review-opencode; use --help"))
		}
		pkg, err := mcpinstall.PrepareOpenCodeReviewConfig(remaining[2], remaining[3], remaining[4],
			remaining[5], remaining[6], remaining[7], remaining[8], remaining[9])
		if err != nil {
			return emit(nil, err)
		}
		return emit(map[string]string{"candidate": remaining[3], "plugin": pkg}, nil)
	}
	if command == "agents install" {
		if len(remaining) == 3 && (remaining[2] == "--help" || remaining[2] == "-h") {
			fmt.Fprint(out, help)
			return 0
		}
		if len(remaining) < 3 || len(remaining) > 4 ||
			(len(remaining) == 4 && remaining[3] != "--preview" && remaining[3] != "--replace") {
			return emit(nil, core.Fail("invalid_input", "expected agents install PACK [--preview | --replace]"))
		}
		preview := len(remaining) == 4 && remaining[3] == "--preview"
		replace := len(remaining) == 4 && remaining[3] == "--replace"
		result, err := mcpinstall.InstallAgents(remaining[2], preview, replace)
		return emit(result, err)
	}
	if command == "review report" {
		if len(remaining) >= 3 && len(remaining) <= 4 && (remaining[len(remaining)-1] == "--help" || remaining[len(remaining)-1] == "-h") {
			fmt.Fprint(out, help)
			return 0
		}
		data, err := runReviewReport(ctx, *dbPath, remaining[2:], in)
		return emit(data, err)
	}
	if command == "review native" || command == "review discovered" {
		if remaining[len(remaining)-1] == "--help" || remaining[len(remaining)-1] == "-h" {
			fmt.Fprint(out, help)
			return 0
		}
		data, err := runNativeReviewHistory(ctx, *dbPath, remaining[2:], in, command == "review discovered")
		return emit(data, err)
	}
	if remaining[0] == "integration" {
		if len(remaining) == 3 && (remaining[2] == "--help" || remaining[2] == "-h") {
			fmt.Fprint(out, help)
			return 0
		}
		data, err := runIntegration(*dbPath, command, remaining[2:])
		return emit(data, err)
	}
	if remaining[0] == "sync" {
		if len(remaining) == 3 && (remaining[2] == "--help" || remaining[2] == "-h") {
			fmt.Fprint(out, help)
			return 0
		}
		data, err := runSync(ctx, *dbPath, command, remaining[2:])
		return emit(data, err)
	}
	if remaining[0] == "issue" || remaining[0] == "activity" {
		if len(remaining) == 3 && (remaining[2] == "--help" || remaining[2] == "-h") {
			fmt.Fprint(out, issueHelp)
			return 0
		}
		data, err := runIssue(ctx, *dbPath, command, remaining[2:], in)
		return emit(data, err)
	}
	if command == "mcp serve" || command == "mcp install" {
		if len(remaining) == 3 && (remaining[2] == "--help" || remaining[2] == "-h") {
			fmt.Fprint(out, help)
			return 0
		}
		if command == "mcp serve" {
			resultOut = stderr
			flags := flag.NewFlagSet(command, flag.ContinueOnError)
			flags.SetOutput(io.Discard)
			enabled := flags.Bool("enable-project-registration", false, "allow explicit local project declarations")
			estimates := flags.Bool("enable-issue-estimates", false, "expose local issue estimate proposals")
			outcomes := flags.Bool("enable-issue-outcomes", false, "expose explicit local issue outcomes; not assignment consent")
			onboarding := flags.String("review-onboarding-socket", "", "explicit operator-managed Unix socket for review project onboarding")
			if err := flags.Parse(remaining[2:]); err != nil || len(flags.Args()) != 0 {
				return emit(nil, core.Fail("invalid_input", "expected: [--db PATH] mcp serve [--enable-project-registration] [--enable-issue-estimates] [--enable-issue-outcomes]"))
			}
			options := mcpserver.Options{EnableProjectRegistration: *enabled, EnableIssueEstimates: *estimates, EnableIssueOutcomes: *outcomes}
			if *onboarding != "" {
				client, err := reviewonboarding.NewClient(*onboarding)
				if err != nil {
					return emit(nil, core.Fail("review_onboarding_unavailable", err.Error()))
				}
				options.ReviewOnboarding = client
			}
			if err := serveMCP(ctx, *dbPath, in, out, options); err != nil {
				return emit(nil, err)
			}
			return 0
		}
		if len(remaining) != 3 || !mcpinstall.Supports(remaining[2]) {
			return emit(nil, core.Fail("invalid_input", "expected: mcp install opencode; unsupported target or additional arguments"))
		}
		path, err := selectedDatabase(*dbPath)
		if err != nil {
			return emit(nil, err)
		}
		result, err := mcpinstall.Install(remaining[2], path)
		return emit(result, err)
	}
	if command == "skill sync" {
		if len(remaining) == 3 && (remaining[2] == "--help" || remaining[2] == "-h") {
			fmt.Fprint(out, help)
			return 0
		}
		if len(remaining) != 3 || remaining[2] != "opencode" {
			return emit(nil, core.Fail("invalid_input", "expected: skill sync opencode; no additional arguments supported"))
		}
		result, err := skillsync.Sync()
		if err != nil {
			return emit(result, core.Fail("skill_sync_failed", "skill sync failed (earlier files may have been updated): "+err.Error()))
		}
		return emit(result, nil)
	}
	f := flag.NewFlagSet(command, flag.ContinueOnError)
	f.SetOutput(io.Discard)
	var name, repo, path, project, prs, sha, reviewer, method, outcome, summary, evidence, id string
	var pr int
	var allowNoChecks bool
	var authorized bool
	var login, gitName, gitEmail, originURL string
	if command == "project add" || command == "project bind" {
		f.StringVar(&login, "github-login", "", "explicit expected GitHub login")
		f.StringVar(&gitName, "git-name", "", "expected Git author and committer name")
		f.StringVar(&gitEmail, "git-email", "", "expected Git author and committer email")
	}
	if command == "project update-git-identity" {
		f.StringVar(&gitName, "git-name", "", "explicit newly approved Git name")
		f.StringVar(&gitEmail, "git-email", "", "explicit newly approved Git email")
		f.BoolVar(&authorized, "authorized", false, "explicit consent for this project and tuple; not inferred")
	}
	if command == "project authorize-checkout" || command == "project revoke-checkout" {
		f.BoolVar(&authorized, "authorized", false, "explicit consent for this project and checkout")
	}
	switch command {
	case "project add":
		f.StringVar(&name, "name", "", "project name")
		f.StringVar(&repo, "repo", "", "canonical repository")
		f.StringVar(&path, "path", "", "optional local path")
		f.BoolVar(&allowNoChecks, "allow-no-checks", false, "explicitly allow no observed checks")
	case "project list":
	case "project origin":
		f.StringVar(&project, "project", "", "registered project")
		f.StringVar(&repo, "repo", "", "confirm canonical repository")
		f.StringVar(&originURL, "origin-url", "", "explicit credential-free associated origin URL")
	case "project bind":
		f.StringVar(&project, "project", "", "unbound registered project")
		f.StringVar(&repo, "repo", "", "confirm registered repository")
	case "project check":
		f.StringVar(&project, "project", "", "registered project")
	case "project checkouts":
		f.StringVar(&project, "project", "", "registered project")
	case "project rebind-checkout", "project update-git-identity", "project authorize-checkout", "project revoke-checkout":
		f.StringVar(&project, "project", "", "registered project")
		f.StringVar(&path, "path", "", "absolute checkout target")
	case "pr sync", "approval plan":
		f.StringVar(&project, "project", "", "registered project")
		f.StringVar(&prs, "prs", "", "explicit comma-separated PRs")
	case "pr list":
		f.StringVar(&project, "project", "", "registered project")
	case "review record":
		f.StringVar(&project, "project", "", "registered project")
		f.IntVar(&pr, "pr", 0, "PR number")
		f.StringVar(&sha, "sha", "", "full lowercase head SHA")
		f.StringVar(&reviewer, "reviewer", "", "technical reviewer")
		f.StringVar(&method, "method", "", "review method")
		f.StringVar(&outcome, "outcome", "", "local verdict")
		f.StringVar(&summary, "summary", "", "summary without secrets")
		f.StringVar(&evidence, "evidence", "", "evidence references without secrets")
	case "review list":
		f.StringVar(&project, "project", "", "registered project")
		f.IntVar(&pr, "pr", 0, "optional PR filter")
	case "approval show", "approval apply", "approval reconcile":
		f.StringVar(&id, "id", "", "stored plan ID")
	default:
		return emit(nil, core.Fail("invalid_input", "unknown command; use --help"))
	}
	if err := f.Parse(remaining[2:]); errors.Is(err, flag.ErrHelp) {
		fmt.Fprint(out, help)
		return 0
	} else if err != nil || len(f.Args()) != 0 {
		return emit(nil, core.Fail("invalid_input", "invalid command flags or unexpected positional arguments; use --help"))
	}
	if strings.HasPrefix(command, "approval ") && command != "approval plan" && id == "" {
		return emit(nil, core.Fail("invalid_input", "--id is required"))
	}
	if command != "project add" && command != "project list" && !strings.HasPrefix(command, "approval show") && command != "approval apply" && command != "approval reconcile" && project == "" {
		return emit(nil, core.Fail("invalid_input", "--project is required"))
	}
	var numbers []int
	if command == "pr sync" || command == "approval plan" {
		for _, n := range strings.Split(prs, ",") {
			value, err := strconv.Atoi(n)
			if err != nil {
				return emit(nil, core.Fail("invalid_input", "--prs must contain positive comma-separated integers"))
			}
			numbers = append(numbers, value)
		}
		if err := service.Numbers(numbers); err != nil {
			return emit(nil, err)
		}
	}
	if command == "review list" && pr < 0 {
		return emit(nil, core.Fail("invalid_input", "invalid PR filter"))
	}
	if command == "project update-git-identity" && !authorized {
		return emit(nil, core.Fail("authorization_required", "obtain explicit authorization for this project and tuple, then pass --authorized"))
	}
	if (command == "project authorize-checkout" || command == "project revoke-checkout") && !authorized {
		return emit(nil, core.Fail("authorization_required", "obtain explicit authorization for this project and checkout, then pass --authorized"))
	}
	if *dbPath == "" {
		var err error
		*dbPath, err = store.DefaultPath()
		if err != nil {
			return emit(nil, err)
		}
	}
	var db *store.Store
	var err error
	if command == "project check" || command == "project checkouts" {
		db, err = store.OpenReadOnly(*dbPath)
	} else {
		db, err = store.Open(*dbPath)
	}
	if err != nil {
		return emit(nil, err)
	}
	defer db.Close()
	if project != "" {
		if _, err = db.Project(project); err != nil {
			return emit(nil, err)
		}
	}
	if runner == nil {
		runner = github.ExecRunner{}
	}
	svc := service.Service{Store: db, GitHub: &github.Client{Runner: runner}}
	var data any
	switch command {
	case "project add":
		data, err = db.AddProject(core.Project{Name: name, Repo: repo, Path: path, AllowNoChecks: allowNoChecks, ExpectedGitHub: login, GitName: gitName, GitEmail: gitEmail})
	case "project bind":
		data, err = db.BindProject(project, repo, login, gitName, gitEmail)
	case "project origin":
		data, err = db.SetProjectOrigin(project, repo, originURL)
	case "project update-git-identity":
		data, err = svc.UpdateGitIdentity(ctx, project, gitName, gitEmail, path, authorized)
	case "project check":
		data, err = svc.CheckProject(ctx, project)
	case "project checkouts":
		data, err = db.Checkouts(project)
	case "project authorize-checkout", "project revoke-checkout":
		data, err = svc.ChangeCheckout(ctx, project, path, command == "project authorize-checkout", authorized)
	case "project rebind-checkout":
		var p core.Project
		p, err = db.Project(project)
		if err == nil {
			var check gitidentity.Result
			check, err = gitidentity.CheckForRebind(ctx, p, path)
			if err == nil {
				data, err = db.RebindRepository(ctx, p, check.Checkout, check.CommonGitDir)
			}
		}
	case "project list":
		data, err = db.Projects()
	case "pr sync":
		data, err = svc.Sync(ctx, project, numbers)
	case "pr list":
		data, err = db.Snapshots(project)
	case "review record":
		data, err = db.Record(core.LocalReview{Project: project, PR: pr, SHA: sha, Reviewer: reviewer, Method: method, Outcome: outcome, Summary: summary, Evidence: evidence})
	case "review list":
		data, err = db.Reviews(project, pr)
	case "approval plan":
		data, err = svc.Plan(ctx, project, numbers)
	case "approval show":
		data, err = svc.Show(id)
	case "approval apply":
		data, err = svc.Apply(ctx, id)
	case "approval reconcile":
		data, err = svc.Reconcile(ctx, id)
	}
	return emit(data, err)
}
