const BOT = 'github-actions[bot]';
const STATUS_CONTEXT = 'CMP e2e / QA';
const STATE_PATTERN = /<!-- cmp-e2e-gate (\{.*?\}) -->/;
const CASE_PREFIX = 'case ';
const RUN_WORKFLOW = 'cmp-e2e-run.yml';

const ACTION_LABELS = {
  run_all: '▶️ **Run all cases on QA**',
  rerun_failed: '🔁 **Re-run failed and cancelled cases**',
  cancel: '⏹️ **Cancel the run**',
  skip: '⏭️ **Skip the QA run** for this commit',
  accept: '✅ **Accept these results** after review',
};

const PHASES = {
  waiting: { title: '⏸️ Waiting for a QA run', actions: ['run_all', 'skip'] },
  starting: { title: '🚀 Starting', actions: [] },
  running: { title: '⏳ Running', actions: ['cancel'] },
  passed: { title: '✅ Passed', actions: ['run_all'] },
  failed: { title: '❌ Failed', actions: ['rerun_failed', 'run_all', 'accept'] },
  cancelled: { title: '⏹️ Cancelled', actions: ['rerun_failed', 'run_all', 'skip'] },
  skipped: { title: '⏭️ Skipped manually', actions: ['run_all'] },
  accepted: { title: '✅ Results accepted manually', actions: ['run_all'] },
};

const RESULTS = {
  success: '✅ Passed',
  failure: '❌ Failed',
  cancelled: '⏹️ Cancelled',
  skipped: '➖ Not run',
};

function parseState(body) {
  const match = body.match(STATE_PATTERN);
  return match ? JSON.parse(match[1]) : null;
}

function tickedAction(body, previous) {
  const ticked = (text, id) => new RegExp(`- \\[[xX]\\] <!-- action:${id} -->`).test(text);
  return Object.keys(ACTION_LABELS).find((id) => ticked(body, id) && !ticked(previous, id)) || '';
}

async function loadRun(github, context, runId) {
  if (!runId) {
    return { run: null, cases: [] };
  }
  const { data: run } = await github.rest.actions.getWorkflowRun({ ...context.repo, run_id: runId });
  const jobs = await github.paginate(github.rest.actions.listJobsForWorkflowRun, {
    ...context.repo,
    run_id: runId,
    filter: 'all',
    per_page: 100,
  });
  const latest = new Map();
  for (const job of jobs) {
    if (!job.name.startsWith(CASE_PREFIX)) {
      continue;
    }
    const name = job.name.slice(CASE_PREFIX.length);
    const seen = latest.get(name);
    if (!seen || job.run_attempt > seen.run_attempt || (job.run_attempt === seen.run_attempt && job.id > seen.id)) {
      latest.set(name, job);
    }
  }
  const cases = [...latest.entries()]
    .sort(([first], [second]) => first.localeCompare(second))
    .map(([name, job]) => ({ name, status: job.status, conclusion: job.conclusion, url: job.html_url }));
  return { run, cases };
}

function derivePhase(state, run, cases) {
  if (state.phase !== 'run') {
    return state.phase;
  }
  const runDone = run && run.status === 'completed';
  const unfinished = cases.some((item) => item.status !== 'completed');
  if (!runDone && (cases.length === 0 || unfinished)) {
    return cases.length === 0 ? 'starting' : 'running';
  }
  if (cases.some((item) => item.conclusion === 'failure')) {
    return 'failed';
  }
  if (cases.length === 0 || unfinished || cases.some((item) => item.conclusion !== 'success')) {
    return 'cancelled';
  }
  return 'passed';
}

function statusFor(phase, state, cases) {
  const failed = cases.filter((item) => item.conclusion === 'failure').length;
  const finished = cases.filter((item) => item.status === 'completed').length;
  const descriptions = {
    waiting: ['pending', 'Deploy to QA, then tick Run all cases on QA in the gate comment.'],
    starting: ['pending', 'Starting the QA run.'],
    running: ['pending', `Running on QA: ${finished} of ${cases.length} cases finished.`],
    passed: ['success', `All ${cases.length} QA cases passed.`],
    failed: ['failure', `${failed} of ${cases.length} QA cases failed.`],
    cancelled: ['pending', 'QA run cancelled. Re-run, run all or skip in the gate comment.'],
    skipped: ['success', `QA run skipped. ${state.note || ''}`],
    accepted: ['success', `Failed results accepted. ${state.note || ''}`],
  };
  const [statusState, description] = descriptions[phase];
  return [statusState, description.replace(/@/g, '').trim().slice(0, 140)];
}

function resultLabel(item) {
  if (item.status === 'completed') {
    return RESULTS[item.conclusion] || item.conclusion;
  }
  return item.status === 'in_progress' ? '⏳ Running' : '🕓 Queued';
}

function render(state, phase, run, cases) {
  const meta = [`**Commit:** \`${state.sha.slice(0, 7)}\``];
  if (run) {
    meta.push(`**Run:** [#${run.run_number}, attempt ${run.run_attempt}](${run.html_url})`);
  }
  if (state.note) {
    meta.push(`**Last action:** ${state.note}`);
  }
  const lines = [
    `<!-- cmp-e2e-gate ${JSON.stringify(state)} -->`,
    `### CMP e2e QA gate: ${PHASES[phase].title}`,
    '',
    meta.join(' · '),
  ];
  if (cases.length) {
    lines.push('', '| Case | Result |', '| --- | --- |');
    lines.push(...cases.map((item) => `| [${item.name}](${item.url}) | ${resultLabel(item)} |`));
  }
  const actions = PHASES[phase].actions;
  if (actions.length) {
    lines.push('', '**Actions:** tick one. This comment updates within about 10 seconds.', '');
    lines.push(...actions.map((id) => `- [ ] <!-- action:${id} --> ${ACTION_LABELS[id]}`));
  } else {
    lines.push('', '_Working on it. This comment updates by itself._');
  }
  return lines.join('\n');
}

async function phaseOf(github, context, state) {
  const { run, cases } = await loadRun(github, context, state.run_id);
  return derivePhase(state, run, cases);
}

async function refresh(github, context, commentId, state) {
  const { run, cases } = await loadRun(github, context, state.run_id);
  const phase = derivePhase(state, run, cases);
  const [statusState, description] = statusFor(phase, state, cases);
  let comment;
  try {
    ({ data: comment } = await github.rest.issues.updateComment({
      ...context.repo,
      comment_id: commentId,
      body: render(state, phase, run, cases),
    }));
  } catch (error) {
    if (error.status === 404) {
      console.log('The gate comment was replaced by a newer commit; nothing to update.');
      return phase;
    }
    throw error;
  }
  await github.rest.repos.createCommitStatus({
    ...context.repo,
    sha: state.sha,
    state: statusState,
    context: STATUS_CONTEXT,
    description,
    target_url: comment.html_url,
  });
  return phase;
}

async function findComment(github, context, number) {
  const comments = await github.paginate(github.rest.issues.listComments, {
    ...context.repo,
    issue_number: number,
    per_page: 100,
  });
  return comments.find((comment) => comment.user.login === BOT && STATE_PATTERN.test(comment.body));
}

async function resetForCommit(github, context, number, sha) {
  const existing = await findComment(github, context, number);
  if (existing) {
    const previous = parseState(existing.body);
    if (previous && previous.run_id) {
      const { data: run } = await github.rest.actions.getWorkflowRun({ ...context.repo, run_id: previous.run_id });
      if (run.status !== 'completed') {
        await github.rest.actions.cancelWorkflowRun({ ...context.repo, run_id: previous.run_id });
      }
    }
    await github.rest.issues.deleteComment({ ...context.repo, comment_id: existing.id });
  }
  const state = { sha, phase: 'waiting', run_id: null, note: '' };
  const { data: comment } = await github.rest.issues.createComment({
    ...context.repo,
    issue_number: number,
    body: `<!-- cmp-e2e-gate ${JSON.stringify(state)} -->\nPreparing the CMP e2e QA gate.`,
  });
  await refresh(github, context, comment.id, state);
}

async function refreshFromRun(github, context, commentId, sha) {
  let comment;
  try {
    ({ data: comment } = await github.rest.issues.getComment({ ...context.repo, comment_id: commentId }));
  } catch (error) {
    if (error.status === 404) {
      console.log('The gate comment was replaced by a newer commit; nothing to update.');
      return;
    }
    throw error;
  }
  const state = parseState(comment.body);
  const ownsRun = state && state.sha === sha && (!state.run_id || state.run_id === context.runId);
  if (!ownsRun || !['starting', 'run'].includes(state.phase)) {
    console.log('The gate comment now belongs to another run or action; nothing to update.');
    return;
  }
  state.phase = 'run';
  state.run_id = context.runId;
  await refresh(github, context, commentId, state);
}

module.exports = {
  ACTION_LABELS,
  BOT,
  PHASES,
  RUN_WORKFLOW,
  parseState,
  phaseOf,
  refresh,
  refreshFromRun,
  resetForCommit,
  tickedAction,
};
