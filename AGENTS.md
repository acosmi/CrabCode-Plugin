# Repository Instructions

## Automated delivery and merge policy (mandatory)

- Agents and automated assistants must never autonomously merge pull requests or branches into `main` without explicit administrator confirmation. By default, do not run `git merge`, merge commits, squash-and-merge, rebase-and-merge, merge API calls, or enable auto-merge.
- An agent may execute a pull request merge (e.g. `gh pr merge ... --squash --admin`) **only after** all required checks and validations pass **and** a repository administrator gives explicit confirmation to merge that specific pull request in the current conversation.
- For every task that changes tracked files, including continued, scheduled, or recurring automation, automatically create or reuse a dedicated working branch. Do not wait for a separate request, and never commit directly to `main`.
- After making the change and running the relevant checks, commit only the intended files, push the working branch, and automatically create or update a pull request targeting `main`.
- Open completed and validated work as ready for administrator review. If the work is incomplete or validation is failing, keep the pull request in draft and clearly state what remains.
- Reuse the existing task branch and pull request for follow-up automation instead of creating duplicates.
- Without explicit administrator merge confirmation for the specific pull request, stop after handing off the pull request.
- Do not weaken, bypass, or remove any GitHub branch protection or ruleset.
