# Issue tracker: GitHub

Issues and PRDs live in GitHub Issues. Run `gh` from the clone so it uses the repository remote.

## Conventions

- **Create an issue**: `gh issue create --title "..." --body "..."`.
- **Read an issue** with `gh issue view <number> --json title,body,labels,comments`.
- **List open issues** with `gh issue list --state open` (30 by default). For the full triage queue,
  fetch every page and filter out pull requests:

  ```bash
  gh api --paginate 'repos/{owner}/{repo}/issues?state=open&per_page=100' \
    --jq '.[] | select(.pull_request == null) | [.number, .title] | @tsv'
  ```

- **Comment on an issue**: `gh issue comment <number> --body "..."`
- **Apply/remove labels**: read [triage-labels.md](triage-labels.md) before applying triage labels.
  Use `gh issue edit <number> --add-label "..."` or `--remove-label "..."`.
- **Close an issue**: `gh issue close <number> --comment "..."`.

Issues and pull requests share a number space. For an ambiguous reference, check
`gh pr view <number>` first. Only issues enter the `/triage` queue.

## Wayfinding operations

Used by `/wayfinder`. A map is one issue whose tickets are native GitHub sub-issues.

- **Map**: create an issue labelled `wayfinder:map`. Its body contains Destination,
  Notes, Decisions so far, Not yet specified, and Out of scope.
- **Child ticket**: create the issue with its `wayfinder:<type>` label, obtain its
  numeric database ID, and attach it to the map:

  ```bash
  child_db_id="$(gh api repos/<owner>/<repo>/issues/<child> --jq .id)"
  gh api --method POST \
    repos/<owner>/<repo>/issues/<map>/sub_issues \
    -F sub_issue_id="$child_db_id"
  ```

  Verify the relationship with:

  ```bash
  gh api --paginate repos/<owner>/<repo>/issues/<map>/sub_issues \
    --jq '.[] | [.number, .title] | @tsv'
  ```

  If native sub-issues are unavailable, add the child to a task list in the map body
  and put `Part of #<map>` at the top of the child body.

- **Blocking**: add a native dependency after all involved issues exist:

  ```bash
  blocker_db_id="$(gh api repos/<owner>/<repo>/issues/<blocker> --jq .id)"
  gh api --method POST \
    repos/<owner>/<repo>/issues/<child>/dependencies/blocked_by \
    -F issue_id="$blocker_db_id"
  ```

  Verify it with:

  ```bash
  gh api --paginate repos/<owner>/<repo>/issues/<child>/dependencies/blocked_by \
    --jq '.[] | [.number, .title] | @tsv'
  ```

  If native dependencies are unavailable, put `Blocked by: #<number>` near the top
  of the child body.

- **Frontier query**: list the map's open sub-issues in map order. Exclude tickets
  with an assignee or any open `blocked_by` dependency. The remaining tickets form
  the frontier; the first is selected by default.
- **Claim**: run `gh issue edit <number> --add-assignee @me` before beginning work.
- **Resolve**: post the answer with `gh issue comment`, close the ticket, and append
  a linked one-line gist to the map's Decisions-so-far section.
