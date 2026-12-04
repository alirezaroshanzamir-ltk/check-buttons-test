const BOT = 'github-actions[bot]';
const STATUS_CONTEXT = 'CMP e2e / QA';
const MARKER = '<!-- cmp-e2e-gate -->';
const CASE_PREFIX = 'case ';

const JOBS = {
  run: '▶️ Run QA tests',
  skip: '⏭️ Skip QA tests',
  accept: '✅ Accept failed results',
};

// An action is ignored when a job listed here also ran in the same attempt, e.g. after "Re-run all jobs".
const OVERRIDDEN_BY = { run: [], skip: ['run'], accept: ['run', 'skip'] };

const PHASES = {
  Waiting: { state: 'pending', title: '⏸️ Waiting for a QA run', actions: ['run', 'skip'] },
  Running: { state: 'pending', title: '⏳ Running on QA', actions: ['cancel'] },
  Passed: { state: 'success', title: '✅ Passed', actions: ['run'] },
  Failed: { state: 'failure', title: '❌ Failed', actions: ['rerun_failed', 'run', 'accept'] },
  Cancelled: { state: 'pending', title: '⏹️ Cancelled', actions: ['rerun_failed', 'run', 'skip'] },
  Skipped: { state: 'success', title: '⏭️ Skipped', actions: ['run'] },
  Accepted: { state: 'success', title: '✅ Failed results accepted', actions: ['run'] },
};

const RESULTS = {
  success: '✅ Passed',
  failure: '❌ Failed',
  cancelled: '⏹️ Cancelled',
};

async function listJobs(github, context) {
  return github.paginate(github.rest.actions.listJobsForWorkflowRun, {
    ...context.repo,
    run_id: context.runId,
    filter: 'all',
    per_page: 100,
  });
}

function latestByName(jobs) {
  const latest = new Map();
  for (const job of jobs) {
    const seen = latest.get(job.name);
    if (!seen || job.run_attempt > seen.run_attempt || (job.run_attempt === seen.run_attempt && job.id > seen.id)) {
      latest.set(job.name, job);
    }
  }
  return latest;
}

function caseJobs(latest) {
  return [...latest.values()]
    .filter((job) => job.name.startsWith(CASE_PREFIX) && job.conclusion !== 'skipped')
    .sort((first, second) => first.name.localeCompare(second.name));
}

async function findComment(github, context, number) {
  const comments = await github.paginate(github.rest.issues.listComments, {
    ...context.repo,
    issue_number: number,
    per_page: 100,
  });
  return comments.find((comment) => comment.user.login === BOT && comment.body.startsWith(MARKER));
}

async function currentStatus(github, context, sha) {
  const { data } = await github.rest.repos.getCombinedStatusForRef({ ...context.repo, ref: sha, per_page: 100 });
  const status = data.statuses.find((item) => item.context === STATUS_CONTEXT);
  const phase = status ? status.description.split(':')[0] : '';
  return { phase: PHASES[phase] ? phase : 'Waiting', description: status ? status.description : '' };
}

function caseLabel(job) {
  if (job.status === 'completed') {
    return RESULTS[job.conclusion] || job.conclusion;
  }
  return job.status === 'in_progress' ? '⏳ Running' : '🕓 Queued';
}

function actionLine(action, latest, run) {
  const jobUrl = (id) => (latest.get(JOBS[id]) || run).html_url;
  const lines = {
    run: `- [${JOBS.run}](${jobUrl('run')}): re-run this job to run every case on QA.`,
    skip: `- [${JOBS.skip}](${jobUrl('skip')}): re-run this job to pass the gate without running the cases.`,
    accept: `- [${JOBS.accept}](${jobUrl('accept')}): re-run this job after reviewing the failures.`,
    rerun_failed: `- [🔁 Re-run failed and cancelled cases](${run.html_url}): click **Re-run jobs**, then **Re-run failed jobs**.`,
    cancel: `- [⏹️ Cancel the run](${run.html_url}): click **Cancel workflow**.`,
  };
  return lines[action];
}

function render(sha, status, run, latest) {
  const phase = PHASES[status.phase];
  const lines = [
    MARKER,
    `### CMP e2e QA gate: ${phase.title}`,
    '',
    `**Commit:** \`${sha.slice(0, 7)}\` · **Gate run:** [#${run.run_number}, attempt ${run.run_attempt}](${run.html_url})`,
  ];
  if (status.description) {
    lines.push('', `> ${status.description}`);
  }
  const cases = caseJobs(latest);
  if (cases.length) {
    lines.push('', '| Case | Result |', '| --- | --- |');
    lines.push(...cases.map((job) => `| [${job.name.slice(CASE_PREFIX.length)}](${job.html_url}) | ${caseLabel(job)} |`));
  }
  lines.push(
    '',
    '**What you can do:** open a link, then use GitHub\'s own button. For a job, that is the 🔄 re-run button at the top of the job or next to it in the sidebar.',
    '',
    ...phase.actions.map((action) => actionLine(action, latest, run)),
  );
  return lines.join('\n');
}

async function update(github, context, sha, phase = '', text = '') {
  const number = context.payload.pull_request.number;
  const { data: pr } = await github.rest.pulls.get({ ...context.repo, pull_number: number });
  if (pr.head.sha !== sha) {
    console.log(`Commit ${sha} is no longer the head of PR #${number}; leaving the gate alone.`);
    return;
  }
  let comment = await findComment(github, context, number);
  if (!comment) {
    ({ data: comment } = await github.rest.issues.createComment({
      ...context.repo,
      issue_number: number,
      body: `${MARKER}\nPreparing the CMP e2e QA gate.`,
    }));
  }
  if (phase) {
    await github.rest.repos.createCommitStatus({
      ...context.repo,
      sha,
      state: PHASES[phase].state,
      context: STATUS_CONTEXT,
      description: `${phase}: ${text}`.replace(/@/g, '').slice(0, 140),
      target_url: comment.html_url,
    });
  }
  const status = await currentStatus(github, context, sha);
  const { data: run } = await github.rest.actions.getWorkflowRun({ ...context.repo, run_id: context.runId });
  const latest = latestByName(await listJobs(github, context));
  await github.rest.issues.updateComment({
    ...context.repo,
    comment_id: comment.id,
    body: render(sha, status, run, latest),
  });
}

async function start(github, context) {
  const sha = context.payload.pull_request.head.sha;
  const { data: run } = await github.rest.actions.getWorkflowRun({ ...context.repo, run_id: context.runId });
  const runs = await github.paginate(github.rest.actions.listWorkflowRuns, {
    ...context.repo,
    workflow_id: run.workflow_id,
    event: 'pull_request',
    branch: context.payload.pull_request.head.ref,
    per_page: 100,
  });
  for (const older of runs) {
    if (older.id !== context.runId && older.head_sha !== sha && older.status !== 'completed') {
      console.log(`Cancelling gate run ${older.html_url} for outdated commit ${older.head_sha}.`);
      await github.rest.actions.cancelWorkflowRun({ ...context.repo, run_id: older.id });
    }
  }
  const existing = await findComment(github, context, context.payload.pull_request.number);
  if (existing) {
    await github.rest.issues.deleteComment({ ...context.repo, comment_id: existing.id });
  }
  await update(github, context, sha, 'Waiting', 'run or skip the QA tests from the gate comment.');
}

async function act(github, context, core, action) {
  const attempt = Number(process.env.GITHUB_RUN_ATTEMPT);
  if (attempt === 1) {
    core.notice(`Nothing to do yet. Re-run "${JOBS[action]}" to use it.`);
    return false;
  }
  const sha = context.payload.pull_request.head.sha;
  const number = context.payload.pull_request.number;
  const { data: pr } = await github.rest.pulls.get({ ...context.repo, pull_number: number });
  if (pr.head.sha !== sha) {
    core.warning(`Commit ${sha.slice(0, 7)} is no longer the head of PR #${number}. Use the gate comment for the latest commit.`);
    return false;
  }
  const jobs = await listJobs(github, context);
  const overriding = OVERRIDDEN_BY[action].find((id) => jobs.some((job) => job.name === JOBS[id] && job.run_attempt === attempt));
  if (overriding) {
    core.notice(`Ignored because "${JOBS[overriding]}" also ran in this attempt.`);
    return false;
  }
  const actor = process.env.GITHUB_TRIGGERING_ACTOR;
  if (action !== 'run' && actor === pr.user.login && process.env.ALLOW_SELF_PASS !== 'true') {
    core.warning(`${actor} opened this PR, so someone else has to ${action} the QA tests.`);
    return false;
  }
  if (action === 'accept') {
    const status = await currentStatus(github, context, sha);
    if (status.phase !== 'Failed') {
      core.notice(`Nothing to accept: the gate is ${status.phase}.`);
      return false;
    }
  }
  const results = {
    run: ['Running', `started by ${actor}.`],
    skip: ['Skipped', `by ${actor} without running the cases.`],
    accept: ['Accepted', `${actor} accepted the failed results.`],
  };
  await update(github, context, sha, ...results[action]);
  return true;
}

async function refresh(github, context) {
  await update(github, context, context.payload.pull_request.head.sha);
}

async function report(github, context) {
  const cases = caseJobs(latestByName(await listJobs(github, context)));
  const passed = cases.filter((job) => job.conclusion === 'success').length;
  const failed = cases.filter((job) => job.conclusion === 'failure').length;
  let result = ['Passed', `all ${cases.length} QA cases passed.`];
  if (passed + failed < cases.length) {
    result = ['Cancelled', `${passed} passed, ${failed} failed, ${cases.length - passed - failed} did not finish.`];
  } else if (failed) {
    result = ['Failed', `${failed} of ${cases.length} QA cases failed.`];
  }
  await update(github, context, context.payload.pull_request.head.sha, ...result);
}

module.exports = { act, refresh, report, start };
