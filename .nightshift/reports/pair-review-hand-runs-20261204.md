# The controller's pair-review tooling and run records live only in a scratch folder the user is removing

- **Operation:** the review loop and pair review run by hand under the user's global rules (`~/.claude/references/pair-review.md` and `~/.claude/references/review-dispatch.md`), not through a Nightshift skill. Reported here because the user has decided that the review loop and the pair review will move into Nightshift, and asked on 2026-12-04 that this be handled there.
- **Source project:** Pluri-Bot and DLSS5-Bot (the repository-home work, its release and the backlog work after it), 2026-11-28 to 2026-12-04.
- **Installed Nightshift version:** 3.3.48 (not involved in the runs).

## What happened

The controller ran every review of that work from the scratch folder `C:/Git/.review/`, which is in no repository and which no repository file cites. On 2026-12-04 the user said they will remove that folder. It holds about 1,800 files (about 73 MB) in five subfolders: `tooling-phase/`, `switchover-phase/` and `release-gate/` hold pair-review rounds, and `adjudication/` and `adjudication2/` hold the decisions on deferred findings. Before removal, the controller found three kinds of content that exist nowhere else.

### 1. Runner scripts the reference does not contain

`pair-review.md` gives the shape of each command (`claude -p --agent reviewer ...`, `codex exec ...`). To run the rounds, the controller wrote PowerShell scripts that implement those commands and the round mechanics. The newest versions are in `release-gate/`; earlier copies in `tooling-phase/` and `switchover-phase/` differ in places. Their sources are appended below, because the folder is going away. What they do:

- `Start-PairAgent.ps1` runs one reviewer or skeptic session (Claude Code or Codex CLI), new or resumed, read-only, from `C:/Git` with the review folder added. It passes the prompt on standard input, kills a session that passes a deadline (75 minutes by default), keeps the raw output and the reply as files, and records the session or Codex thread id in a `.session` file for later resumes.
- `Start-Round.ps1` starts the two reviewers of each named category (Opus on Claude Code, Sol on Codex) in parallel and waits for both.
- `Start-Skeptics.ps1` starts one skeptic per reviewer report, from the other model family, writing each skeptic's prompt file.
- `Run-Turn.ps1` and `Run-Turns.ps1` run one turn of the proposal conversation by resuming the named reviewer session, and append the reply to the round's transcript through `Add-Turn.ps1`.
- `Get-ClaudeResumeCache.ps1` and `Get-CodexResumeCache.ps1` read the cache figures of a resumed session's first model call, for the cache check that `review-dispatch.md` asks for after every resume.
- `Write-Diffs.ps1` writes the per-round diffs of both repositories.

The scripts are hard-wired to this run: the working directory `C:/Git`, the model ids `claude-opus-5-5` and `gpt-6.2-sol`, the category names `code` and `docs`, and file names keyed on the round (`r23-docs-opus-<stamp>.md`, `s23-docs-opus-by-sol-<stamp>.md`). The brief, skeptic brief and proposal-rules files were written by hand per round from the previous round's copy; `Start-Skeptics.ps1` reads the brief as `brief-<category>.md`, so each round's brief was copied over that name.

Observed while using them on 2026-12-04: twice the controller started a round in the same tool batch as the edit or copy of the brief it reads, so the round could have started on the previous brief; a byte comparison afterwards showed the current brief was in place. Nothing in the scripts checks that the brief a round reads is that round's.

### 2. Decision records that hold the only account of dropped findings

`adjudication/decisions.md`, `adjudication2/decisions.md` and the `dispositions.md` in each of `tooling-phase/`, `switchover-phase/` and `release-gate/` (a few hundred KB in all) record, per finding, its final severity and its disposition with the user's words. Every finding the user chose to track went into the two projects' backlogs. The roughly 190 findings the user dropped or skipped are recorded only here. The repository-home design keeps review briefs and reviewer transcripts out of both repositories, so they have no home there either. The earlier inbox report `2026-12-04-pair-review-dispositions-record-fields.md` already notes that a record kept in a scratch folder is not a durable home for deferred findings.

### 3. Run evidence beyond what the reference's history section records

The section "What the runs have tested" in `pair-review.md` describes two runs (2026-11-27 and 2026-11-30). The transcripts in the folder cover further runs: `release-gate/` alone holds rounds 1 to 27 of the publication gate and later backlog work, including proposal conversations that ended in an accepted proposal in four or five turns, skeptic refutations that the controller checked against the reviewer's concrete case (for example round 27, Sol D1), clean rounds followed by user decisions to fix minor findings that then started further rounds (rounds 23 to 27, where each fix round surfaced new minor findings in the edited prose until the user ended the loop at the first round without a surviving important finding), and rounds where one reviewer was clean and the other not clean on the same text (rounds 25 to 27). None of this is summarized anywhere outside the transcripts and the dispositions files.

## Uncertainty

- The controller did not compare the three copies of each script line by line; it is not established which differences are fixes and which are adaptations to a phase.
- Whether the user removes the folder before this report is triaged is not known; if they do, only the script sources below survive.

## Script sources (from `C:/Git/.review/release-gate/`, as of 2026-12-04)

### `Start-PairAgent.ps1`

```powershell
param(
    [Parameter(Mandatory)][ValidateSet('claude', 'codex')][string]$Host_,
    [Parameter(Mandatory)][string]$Name,
    [Parameter(Mandatory)][string]$PromptFile,
    [string]$Resume = '',
    [switch]$Reviewer,
    [int]$DeadlineMinutes = 75
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
# Runs one reviewer or skeptic session on the command line, read-only, from C:/Git with this folder added, and keeps its reply in a file.
# A session that passes its deadline is killed, so a hung session ends.
$dir = $PSScriptRoot
$stamp = (Get-Date).ToString('yyyyMMdd-HHmmss')
$prompt = (Get-Content -LiteralPath $PromptFile -Raw).Trim()
$raw = Join-Path $dir "$Name-$stamp.raw"
$reply = Join-Path $dir "$Name-$stamp.md"
$sessionFile = Join-Path $dir "$Name.session"
$start = [Diagnostics.ProcessStartInfo]::new()
$start.WorkingDirectory = 'C:/Git'
$start.RedirectStandardOutput = $true
$start.RedirectStandardError = $true
$start.RedirectStandardInput = $true
$start.UseShellExecute = $false
if ($Host_ -ceq 'claude') {
    $start.FileName = (Get-Command claude).Source
    $session = if ($Resume.Length -gt 0) { $Resume } else { [Guid]::NewGuid().ToString() }
    $arguments = @('-p')
    if ($Reviewer) { $arguments += @('--agent', 'reviewer') }
    $arguments += @('--model', 'claude-opus-5-5', '--output-format', 'json')
    $arguments += $(if ($Resume.Length -gt 0) { @('--resume', $session) } else { @('--session-id', $session) })
    $arguments += @('--tools', 'Read,Grep,Glob', '--permission-prompts', 'none', '--add-dir', $dir)
}
else {
    $start.FileName = (Get-Command codex).Source
    if ($Resume.Length -gt 0) { $arguments = @('exec', 'resume', '--skip-git-repo-check', '-m', 'gpt-6.2-sol', '-c', 'sandbox_mode="read-only"', '--json', '-o', $reply, $Resume, '-') }
    else { $arguments = @('exec', '-m', 'gpt-6.2-sol', '-s', 'read-only', '--skip-git-repo-check', '-C', 'C:/Git', '--json', '-o', $reply, '-') }
}
foreach ($argument in $arguments) { $start.ArgumentList.Add($argument) }
$process = [Diagnostics.Process]::Start($start)
$process.StandardInput.Write($prompt)
$process.StandardInput.Close()
$stdout = $process.StandardOutput.ReadToEndAsync()
$stderr = $process.StandardError.ReadToEndAsync()
if (-not $process.WaitForExit($DeadlineMinutes * 60 * 1000)) {
    $process.Kill($true)
    "deadline passed after $DeadlineMinutes minutes; killed"
}
$process.WaitForExit()
[IO.File]::WriteAllText($raw, $stdout.Result + [Environment]::NewLine + '--- stderr' + [Environment]::NewLine + $stderr.Result)
if ($Host_ -ceq 'claude') {
    $json = $stdout.Result | ConvertFrom-Json -DateKind String
    [IO.File]::WriteAllText($reply, [string]$json.result)
    $session = [string]$json.session_id
}
else {
    $thread = @($stdout.Result -split "`n" | Where-Object { $_ -match '"thread_id"' } | Select-Object -First 1)
    $session = if ($thread.Count -gt 0) { [string]($thread[0] | ConvertFrom-Json).thread_id } else { $Resume }
}
Set-Content -LiteralPath $sessionFile -Value $session
"exit $($process.ExitCode) session $session reply $reply"
```

### `Start-Round.ps1`

```powershell
param([Parameter(Mandatory)][string]$Round, [string]$Categories = 'code,docs')
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
# Starts the two reviewers of each named category of one round at once, each in its own process, and waits for all of them.
$dir = $PSScriptRoot
$wanted = @($Categories.Split(',') | ForEach-Object { $_.Trim() })
$specs = @(@('claude', 'code', 'opus'), @('codex', 'code', 'sol'), @('claude', 'docs', 'opus'), @('codex', 'docs', 'sol')) | Where-Object { $wanted -ccontains $_[1] }
$jobs = foreach ($spec in $specs) {
    if ($spec.Count -ne 3) { throw 'A reviewer row is not a triple.' }
    $arguments = @('-NoProfile', '-File', (Join-Path $dir 'Start-PairAgent.ps1'), '-Host_', $spec[0], '-Name', ("$Round-$($spec[1])-$($spec[2])"), '-PromptFile', (Join-Path $dir ("prompt-$($spec[1]).md")))
    if ($spec[0] -ceq 'claude') { $arguments += '-Reviewer' }
    Start-Process -FilePath 'pwsh' -ArgumentList $arguments -NoNewWindow -PassThru -RedirectStandardOutput (Join-Path $dir "$Round-$($spec[1])-$($spec[2]).launch.txt")
}
$jobs | Wait-Process
foreach ($spec in $specs) { Get-Content (Join-Path $dir "$Round-$($spec[1])-$($spec[2]).launch.txt") }
```

### `Start-Skeptics.ps1`

```powershell
param([Parameter(Mandatory)][string]$Round, [string]$Categories = 'code,docs')
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
# Starts one skeptic per reviewer report of the round, each from the other model family, and waits for all of them.
$dir = $PSScriptRoot
$rows = foreach ($category in @($Categories.Split(',') | ForEach-Object { $_.Trim() })) {
    foreach ($reviewer in @('opus', 'sol')) {
        $report = @(Get-ChildItem -LiteralPath $dir -Filter "$Round-$category-$reviewer-*.md" | Sort-Object Name | Select-Object -Last 1)
        if ($report.Count -ne 1) { throw "No $Round $category $reviewer report." }
        $skepticHost = if ($reviewer -ceq 'opus') { 'codex' } else { 'claude' }
        $skeptic = if ($reviewer -ceq 'opus') { 'sol' } else { 'opus' }
        $name = "s$($Round.Substring(1))-$category-$reviewer-by-$skeptic"
        $prompt = Join-Path $dir "prompt-$name.md"
        [IO.File]::WriteAllText($prompt, "Read the skeptic brief at $dir/brief-skeptic.md and follow it. The reviewers' brief is $dir/brief-$category.md, and the diffs and base files it names are in the same folder. The report you test is $($report[0].FullName). Your final message is your report.`r`n")
        [pscustomobject]@{ Host = $skepticHost; Name = $name; Prompt = $prompt }
    }
}
$processes = foreach ($row in $rows) {
    Start-Process -FilePath 'pwsh' -ArgumentList @('-NoProfile', '-File', (Join-Path $dir 'Start-PairAgent.ps1'), '-Host_', $row.Host, '-Name', $row.Name, '-PromptFile', $row.Prompt) -NoNewWindow -PassThru -RedirectStandardOutput (Join-Path $dir "$($row.Name).launch.txt")
}
$processes | Wait-Process
foreach ($row in $rows) { Get-Content (Join-Path $dir "$($row.Name).launch.txt") }
```

### `Run-Turn.ps1`

```powershell
param([Parameter(Mandatory)][string]$Category, [Parameter(Mandatory)][string]$Round, [Parameter(Mandatory)][int]$Turn, [Parameter(Mandatory)][ValidateSet('opus', 'sol')][string]$Model, [Parameter(Mandatory)][string]$ResumeName)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
# Runs one turn of a proposal conversation by resuming the named session, then appends the reply to the round's transcript.
$dir = $PSScriptRoot
$rules = Join-Path $dir "rules-propose-$Category-$Round.md"
$transcript = Join-Path $dir "turns-$Category-$Round.md"
$prompt = Join-Path $dir "prompt-$Category-$Round-t$Turn.md"
$text = if ($Turn -eq 1) { "Your review is done, and the skeptics have tested both reports. Read $rules and take the first turn it describes. Your final message is your turn." }
    elseif ($Turn -eq 2) { "Your review is done, and the skeptics have tested both reports. Read $rules and the transcript $transcript, which holds your peer's first turn. Take the next turn the rules describe. It is your first turn, so give your position on each of your peer's findings too. Your final message is your turn." }
    else { "Your peer has taken its turn. Read the transcript $transcript again: its last turn is the current proposal. Take the next turn that $rules describes: accept the current proposal word for word, saying what you checked, or post the next complete proposal with a reason for each difference. Your final message is your turn." }
[IO.File]::WriteAllText($prompt, $text + "`r`n")
$name = "$Category-$Round-t$Turn-$Model"
$session = (Get-Content (Join-Path $dir "$ResumeName.session")).Trim()
$arguments = @('-NoProfile', '-File', (Join-Path $dir 'Start-PairAgent.ps1'), '-Host_', $(if ($Model -ceq 'opus') { 'claude' } else { 'codex' }), '-Name', $name, '-PromptFile', $prompt, '-Resume', $session)
if ($Model -ceq 'opus') { $arguments += '-Reviewer' }
& pwsh @arguments
$reply = Get-ChildItem -LiteralPath $dir -Filter "$name-*.md" | Sort-Object Name | Select-Object -Last 1
if ($Turn -eq 1) { Copy-Item -LiteralPath $reply.FullName -Destination $transcript }
else { & pwsh -NoProfile -File (Join-Path $dir 'Add-Turn.ps1') -Transcript $transcript -Turn $reply.FullName }
"turn $Turn reply $($reply.FullName) ($($reply.Length) bytes)"
```

### `Run-Turns.ps1`

```powershell
param([Parameter(Mandatory)][string]$Round, [Parameter(Mandatory)][int]$Turn, [Parameter(Mandatory)][string]$Code, [Parameter(Mandatory)][string]$Docs)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
# Runs the same turn of the code and the documentation proposals at once. -Code and -Docs name the model whose turn it is, opus or sol,
# or skip for a category whose conversation has ended.
$dir = $PSScriptRoot
$processes = foreach ($row in @(@('code', $Code), @('docs', $Docs))) {
    if ($row.Count -ne 2) { throw 'A turn row is not a pair.' }
    if ($row[1] -ceq 'skip') { continue }
    if ($row[1] -cnotin @('opus', 'sol')) { throw "Unknown model $($row[1])." }
    $arguments = @('-NoProfile', '-File', (Join-Path $dir 'Run-Turn.ps1'), '-Category', $row[0], '-Round', $Round, '-Turn', [string]$Turn, '-Model', $row[1], '-ResumeName', "$Round-$($row[0])-$($row[1])")
    Start-Process -FilePath 'pwsh' -ArgumentList $arguments -NoNewWindow -PassThru -RedirectStandardOutput (Join-Path $dir "turn-$($row[0])-$Round-t$Turn.launch.txt")
}
$processes | Wait-Process
foreach ($category in @('code', 'docs')) { $path = Join-Path $dir "turn-$category-$Round-t$Turn.launch.txt"; if (Test-Path -LiteralPath $path) { Get-Content $path } }
```

### `Add-Turn.ps1`

```powershell
param([Parameter(Mandatory)][string]$Transcript, [Parameter(Mandatory)][string]$Turn)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
# Appends one turn's reply, unchanged, to the transcript of the conversation.
$text = [IO.File]::ReadAllText($Transcript)
$add = [IO.File]::ReadAllText($Turn)
[IO.File]::WriteAllText($Transcript, $text.TrimEnd() + "`r`n`r`n---`r`n`r`n" + $add.TrimEnd() + "`r`n", [Text.UTF8Encoding]::new($false))
"appended $Turn"
```

### `Get-ClaudeResumeCache.ps1`

```powershell
param([Parameter(Mandatory)][string]$Session, [Parameter(Mandatory)][string]$Since)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
# Finds a Claude Code session transcript and prints the usage of the first assistant call written after the resume time.
$file = Get-ChildItem -Path (Join-Path $HOME '.claude/projects') -Recurse -Filter "$Session.jsonl" | Select-Object -First 1
if ($null -eq $file) { 'transcript not found'; return }
$sinceTime = [DateTimeOffset]::Parse($Since)
foreach ($line in [IO.File]::ReadLines($file.FullName)) {
    if ($line -notmatch '"type":"assistant"') { continue }
    $entry = $line | ConvertFrom-Json -DateKind String
    if ([DateTimeOffset]::Parse([string]$entry.timestamp) -lt $sinceTime) { continue }
    $usage = $entry.message.usage
    $total = $usage.input_tokens + $usage.cache_read_input_tokens + $usage.cache_creation_input_tokens
    'first call after resume: read {0}, created {1}, uncached {2} ({3:P0} read)' -f $usage.cache_read_input_tokens, $usage.cache_creation_input_tokens, $usage.input_tokens, ($usage.cache_read_input_tokens / [Math]::Max(1, $total))
    return
}
'no assistant call after the resume time'
```

### `Get-CodexResumeCache.ps1`

```powershell
param([Parameter(Mandatory)][string]$Session, [Parameter(Mandatory)][string]$Since)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
# Finds the Codex rollout of a session and prints the first per-call token record written after the resume time (ISO 8601, UTC).
$file = Get-ChildItem -Path (Join-Path $HOME '.codex/sessions') -Recurse -Filter "*$Session*.jsonl" | Select-Object -First 1
if ($null -eq $file) { 'rollout not found'; return }
$sinceTime = [DateTimeOffset]::Parse($Since)
foreach ($line in [IO.File]::ReadLines($file.FullName)) {
    if ($line -notmatch '"token_count"') { continue }
    $event = $line | ConvertFrom-Json -DateKind String
    if ([DateTimeOffset]::Parse([string]$event.timestamp) -lt $sinceTime) { continue }
    $last = $event.payload.info.last_token_usage
    'first call after resume: input {0}, cached {1} ({2:P0})' -f $last.input_tokens, $last.cached_input_tokens, ($last.cached_input_tokens / [Math]::Max(1, $last.input_tokens))
    return
}
'no per-call record after the resume time'
```

### `Write-Diffs.ps1`

```powershell
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
# Writes the publication gate's gap diffs: the parts of origin/main..v1-1 that no earlier clean review covered, per repository and category.
# The base and end commits are the reviewed states from before the autosquash rewrites; they remain in each clone's object store.
$dir = $PSScriptRoot
$sets = @(
    , @('diff-pluri-docs.txt', 'C:/Git/Pluri-Bot', '893fc0a', '47d1046', '')
    , @('diff-pluri-docs.txt', 'C:/Git/Pluri-Bot', '05dc25b', '23d0225', '')
    , @('diff-pluri-docs.txt', 'C:/Git/Pluri-Bot', 'bffa984', '510fc07', '')
    , @('diff-pluri-docs.txt', 'C:/Git/Pluri-Bot', '510fc07', '4067b50', 'docs/repository-home/2026-11-20-repository-home-design.md|.nightshift/BUGS.md')
    , @('diff-dlss5-code.txt', 'C:/Git/DLSS5-Bot', 'd4a384b', 'b38f4cc', 'tools/Build-Package.ps1')
    , @('diff-dlss5-code.txt', 'C:/Git/DLSS5-Bot', '303b163', '430ffcd', 'AGENTS.md|tools/Build-Package.ps1')
    , @('diff-dlss5-code.txt', 'C:/Git/DLSS5-Bot', '5f1cf0f', '625f748', 'records/releases')
    , @('diff-dlss5-docs.txt', 'C:/Git/DLSS5-Bot', 'e24f87b', 'b38f4cc', 'records/v1-1.md')
    , @('diff-dlss5-docs.txt', 'C:/Git/DLSS5-Bot', '5f1cf0f', '625f748', 'records/v1-1.md')
    , @('diff-pluri-docs-r1-fixes.txt', 'C:/Git/Pluri-Bot', '03ec502', '968b545', '')
    , @('diff-dlss5-docs-r1-fixes.txt', 'C:/Git/DLSS5-Bot', '625f748', 'e0812c5', '')
)
$texts = [ordered]@{}
foreach ($set in $sets) {
    if ($set.Count -ne 5) { throw 'A diff entry is not a quintuple.' }
    $base = (& git -C $set[1] rev-parse --verify ($set[2] + '^{commit}')).Trim()
    $end = (& git -C $set[1] rev-parse --verify ($set[3] + '^{commit}')).Trim()
    $paths = if ($set[4].Length -gt 0) { @('--') + @($set[4].Split('|')) } else { @() }
    $body = & git -C $set[1] diff --no-color --unified=8 "$base..$end" @paths | Out-String
    $header = "===== $($set[1]) $base..$end $($set[4])`r`n"
    if (-not $texts.Contains($set[0])) { $texts[$set[0]] = '' }
    $texts[$set[0]] += $header + $body + "`r`n"
}
foreach ($name in $texts.Keys) {
    [IO.File]::WriteAllText((Join-Path $dir $name), $texts[$name], [Text.UTF8Encoding]::new($false))
    '{0}: {1} bytes' -f $name, $texts[$name].Length
}
```
