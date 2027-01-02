// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Records CLA acceptances made by pull request comment and reports a "CLA"
// commit status on the pull request head. Runs under pull_request_target from
// the base branch, so it must never read or run code from the pull request.

export const CLA_VERSION = "1.0";
export const SIGN_PHRASE =
  `I have read the TabLibrary CLA ${CLA_VERSION} and I agree to it.`;
export const RECHECK_PHRASE = "recheck";
export const STATUS_CONTEXT = "CLA";
export const SIGNATURES_BRANCH = "cla-signatures";
export const SIGNATURES_PATH = `signatures/cla-${CLA_VERSION}.json`;
const COMMENT_MARKER = "<!-- cla-check -->";

/** Parses one GitHub login per line; `#` starts a comment. */
export function parseAllowlist(text) {
  return new Set(
    text
      .split("\n")
      .map((line) => line.replace(/#.*/, "").trim().toLowerCase())
      .filter(Boolean),
  );
}

/**
 * Splits a pull request into GitHub users who must accept the CLA and commits
 * whose author email is not linked to any GitHub account. The person who
 * opened it is included because anyone can set a commit's author email.
 */
export function contributors(opener, commits) {
  const users = new Map();
  const unlinked = [];
  if (opener.type !== "Bot") {
    users.set(opener.id, { login: opener.login, id: opener.id });
  }
  for (const commit of commits) {
    const author = commit.author;
    if (!author) {
      unlinked.push({
        sha: commit.sha.slice(0, 7),
        name: commit.commit.author.name,
      });
      continue;
    }
    if (author.type === "Bot") continue;
    users.set(author.id, { login: author.login, id: author.id });
  }
  return { users: [...users.values()], unlinked };
}

export function findUnsigned(users, signatures, allowlist) {
  const signedIds = new Set(signatures.map((s) => s.id));
  return users.filter(
    (u) => !allowlist.has(u.login.toLowerCase()) && !signedIds.has(u.id),
  );
}

/** The phrase needs its own line; quoted lines start with `>` and never match. */
export function isSignComment(body) {
  return body.split("\n").some((line) => line.trim() === SIGN_PHRASE);
}

export function isRecheckComment(body) {
  return body.trim().toLowerCase() === RECHECK_PHRASE;
}

export function claStatus(unsigned, unlinked) {
  if (unlinked.length) {
    return {
      state: "failure",
      description: "Commits not linked to a GitHub account",
    };
  }
  if (unsigned.length) {
    return {
      state: "failure",
      description: `Waiting for ${unsigned.length} CLA acceptance(s)`,
    };
  }
  return {
    state: "success",
    description: `All contributors accepted CLA ${CLA_VERSION}`,
  };
}

export function claComment({ unsigned, unlinked, docsUrl }) {
  if (!unsigned.length && !unlinked.length) {
    return `${COMMENT_MARKER}\nEveryone on this pull request has accepted the CLA ${CLA_VERSION}. Thank you. You will not be asked again for this version. If another open pull request is still waiting for you, comment \`recheck\` on it.`;
  }
  const lines = [
    COMMENT_MARKER,
    `Thank you for your pull request. Before it can merge, everyone who opened it or wrote its commits accepts the [Contributor License Agreement](${docsUrl}/CLA.md). You do this once, not on every pull request.`,
  ];
  if (unsigned.length) {
    lines.push(
      "",
      "To accept, read the agreement, then reply to this pull request with this sentence on its own line:",
      "",
      "```text",
      SIGN_PHRASE,
      "```",
      "",
      `If you contribute on behalf of an employer, your employer signs the [entity agreement](${docsUrl}/CLA-ENTITY.md) first.`,
      "",
      `Waiting for: ${unsigned.map((u) => `@${u.login}`).join(", ")}`,
    );
  }
  if (unlinked.length) {
    lines.push(
      "",
      "These commits use an email that is not linked to a GitHub account. Add the email to your account, or amend the commits, then comment `recheck`:",
      ...unlinked.map((c) => `- ${c.sha} (${c.name})`),
    );
  }
  return lines.join("\n");
}

async function ensureSignaturesBranch(github, owner, repo, defaultBranch) {
  try {
    await github.rest.repos.getBranch({
      owner,
      repo,
      branch: SIGNATURES_BRANCH,
    });
  } catch (error) {
    if (error.status !== 404) throw error;
    const { data: base } = await github.rest.repos.getBranch({
      owner,
      repo,
      branch: defaultBranch,
    });
    await github.rest.git.createRef({
      owner,
      repo,
      ref: `refs/heads/${SIGNATURES_BRANCH}`,
      sha: base.commit.sha,
    });
  }
}

async function loadSignatures(github, owner, repo) {
  try {
    const { data } = await github.rest.repos.getContent({
      owner,
      repo,
      path: SIGNATURES_PATH,
      ref: SIGNATURES_BRANCH,
    });
    return {
      signatures: JSON.parse(
        Buffer.from(data.content, "base64").toString("utf8"),
      ),
      sha: data.sha,
    };
  } catch (error) {
    if (error.status !== 404) throw error;
    return { signatures: [], sha: undefined };
  }
}

async function recordSignature(github, owner, repo, store, signature) {
  const signatures = [...store.signatures, signature];
  await github.rest.repos.createOrUpdateFileContents({
    owner,
    repo,
    branch: SIGNATURES_BRANCH,
    path: SIGNATURES_PATH,
    sha: store.sha,
    message: `Record CLA ${CLA_VERSION} acceptance by ${signature.login}`,
    content: Buffer.from(`${JSON.stringify(signatures, null, 2)}\n`).toString(
      "base64",
    ),
  });
  return signatures;
}

async function upsertComment(
  github,
  owner,
  repo,
  issueNumber,
  body,
  createIfMissing,
) {
  const comments = await github.paginate(github.rest.issues.listComments, {
    owner,
    repo,
    issue_number: issueNumber,
    per_page: 100,
  });
  const existing = comments.find((c) => c.body?.startsWith(COMMENT_MARKER));
  if (existing) {
    if (existing.body !== body) {
      await github.rest.issues.updateComment({
        owner,
        repo,
        comment_id: existing.id,
        body,
      });
    }
  } else if (createIfMissing) {
    await github.rest.issues.createComment({
      owner,
      repo,
      issue_number: issueNumber,
      body,
    });
  }
}

export async function run({ github, context, allowlistText }) {
  const { owner, repo } = context.repo;
  const comment = context.payload.comment;
  if (
    comment && !isSignComment(comment.body) && !isRecheckComment(comment.body)
  ) return;

  const pullNumber = context.payload.pull_request?.number ??
    context.payload.issue.number;
  const defaultBranch = context.payload.repository.default_branch;
  const { data: pr } = await github.rest.pulls.get({
    owner,
    repo,
    pull_number: pullNumber,
  });
  const commits = await github.paginate(github.rest.pulls.listCommits, {
    owner,
    repo,
    pull_number: pullNumber,
    per_page: 100,
  });
  const { users, unlinked } = contributors(pr.user, commits);

  await ensureSignaturesBranch(github, owner, repo, defaultBranch);
  const store = await loadSignatures(github, owner, repo);
  let signatures = store.signatures;
  const signer = comment?.user;
  if (
    comment && isSignComment(comment.body) &&
    users.some((u) => u.id === signer.id) &&
    !signatures.some((s) => s.id === signer.id)
  ) {
    signatures = await recordSignature(github, owner, repo, store, {
      login: signer.login,
      id: signer.id,
      version: CLA_VERSION,
      acceptedAt: comment.created_at,
      pullRequest: pullNumber,
      comment: comment.html_url,
    });
  }

  const unsigned = findUnsigned(
    users,
    signatures,
    parseAllowlist(allowlistText),
  );
  const status = claStatus(unsigned, unlinked);
  const docsUrl = `https://github.com/${owner}/${repo}/blob/${defaultBranch}`;
  await github.rest.repos.createCommitStatus({
    owner,
    repo,
    sha: pr.head.sha,
    context: STATUS_CONTEXT,
    target_url: `${docsUrl}/CLA.md`,
    ...status,
  });
  await upsertComment(
    github,
    owner,
    repo,
    pullNumber,
    claComment({ unsigned, unlinked, docsUrl }),
    status.state === "failure",
  );
}
