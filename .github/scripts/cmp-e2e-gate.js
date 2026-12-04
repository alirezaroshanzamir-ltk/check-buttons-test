const MARKER = '<!-- cmp-e2e-gate';
const BOT = 'github-actions[bot]';
const STATUS_CONTEXT = 'CMP e2e / QA';
const RUN = {
  id: 'run',
  label: '**Run on QA**: run all scenarios on all five brands against this commit',
};
const PASS = {
  id: 'pass',
  label: '**Pass manually**: skip the QA run, or accept failed results after review',
};

function render(sha, lines, boxes) {
  return [
    `${MARKER} sha=${sha} -->`,
    '### CMP e2e QA gate',
    '',
    ...lines,
    ...(boxes.length ? ['', ...boxes.map((box) => `- [ ] <!-- ${box.id} --> ${box.label}`)] : []),
  ].join('\n');
}

function commentSha(body) {
  const match = body.match(/<!-- cmp-e2e-gate sha=([0-9a-f]{40}) -->/);
  return match ? match[1] : '';
}

function ticked(body, previous) {
  const isTicked = (text, id) => new RegExp(`- \\[[xX]\\] <!-- ${id} -->`).test(text);
  return [RUN.id, PASS.id].find((id) => isTicked(body, id) && !isTicked(previous, id)) || '';
}

async function findComment(github, context, number) {
  const comments = await github.paginate(github.rest.issues.listComments, {
    ...context.repo,
    issue_number: number,
    per_page: 100,
  });
  return comments.find((comment) => comment.user.login === BOT && comment.body.includes(MARKER));
}

async function replaceComment(github, context, number, body) {
  const existing = await findComment(github, context, number);
  if (existing) {
    await github.rest.issues.deleteComment({ ...context.repo, comment_id: existing.id });
  }
  await github.rest.issues.createComment({ ...context.repo, issue_number: number, body });
}

async function updateComment(github, context, commentId, body) {
  await github.rest.issues.updateComment({ ...context.repo, comment_id: commentId, body });
}

async function setStatus(github, context, sha, state, description) {
  await github.rest.repos.createCommitStatus({
    ...context.repo,
    sha,
    state,
    context: STATUS_CONTEXT,
    description: description.slice(0, 140),
    target_url: `${context.serverUrl}/${context.repo.owner}/${context.repo.repo}/actions/runs/${context.runId}`,
  });
}

async function currentState(github, context, sha) {
  const { data } = await github.rest.repos.getCombinedStatusForRef({ ...context.repo, ref: sha });
  const status = data.statuses.find((entry) => entry.context === STATUS_CONTEXT);
  return status ? status.state : '';
}

module.exports = {
  BOT,
  PASS,
  RUN,
  commentSha,
  currentState,
  render,
  replaceComment,
  setStatus,
  ticked,
  updateComment,
};
