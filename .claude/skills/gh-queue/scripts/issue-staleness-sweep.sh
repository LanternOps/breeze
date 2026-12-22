#!/usr/bin/env bash
# Full staleness sweep over every open issue: prints each one that is waiting on
# the maintainer.
#
#   .claude/skills/gh-queue/scripts/issue-staleness-sweep.sh        # from the repo root
#   ME=<login> REPO=<owner/name> .../issue-staleness-sweep.sh
#
# An issue is printed when:
#   - its last comment by a person is from someone other than ME, whoever filed
#     the issue. Issues filed under ME's own account are included: Discord-triage
#     issues are filed that way, and outside replies on them were hidden by the
#     earlier sweep that skipped them (24 threads, found 2026-12-02); or
#   - it has no comment by a person and was filed by a person other than ME.
#
# Bot comments are ignored when picking the last comment, so a CI or perf bot
# posting after a reporter does not hide the reporter. Only the last 20 comments
# of an issue are read; a thread whose last 20 comments are all from bots is
# treated as having none.
set -euo pipefail

ME="${ME:-ToddHebebrand}"
REPO="${REPO:-LanternOps/breeze}"
OWNER="${REPO%%/*}"
NAME="${REPO##*/}"

# shellcheck disable=SC2016  # $endCursor, $owner and $name are GraphQL variables
gh api graphql --paginate -f owner="$OWNER" -f name="$NAME" -f query='
query($owner:String!, $name:String!, $endCursor:String) {
  repository(owner:$owner, name:$name) {
    issues(first:100, states:OPEN, after:$endCursor, orderBy:{field:CREATED_AT, direction:ASC}) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number title
        author { login __typename }
        labels(first:30) { nodes { name } }
        comments(last:20) { nodes { author { login __typename } createdAt } }
      }
    }
  }
}' --jq '.data.repository.issues.nodes[]' \
  | jq -r --arg me "$ME" '
      ([.comments.nodes[] | select(.author != null and .author.__typename != "Bot")] | last) as $last
      | (.author.login // "ghost") as $by
      | ((.author.__typename // "User") == "Bot") as $byBot
      | select(
          ($last != null and $last.author.login != $me)
          or ($last == null and $by != $me and ($byBot | not))
        )
      | [ "#\(.number)",
          "by \($by)",
          (if $last == null then "last=NONE (waiting on me)"
           else "last=\($last.author.login)@\($last.createdAt[:10])" end),
          "[\([.labels.nodes[].name] | join(","))]",
          .title[:70]
        ] | @tsv'
