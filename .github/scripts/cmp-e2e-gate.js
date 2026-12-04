const STATUS_CONTEXT = 'CMP e2e / QA';
const START = '<!-- cmp-e2e-gate:start -->';
const END = '<!-- cmp-e2e-gate:end -->';
const NOTE_MARKER = '<!-- cmp-e2e-gate:note -->';
const NOTE_PATTERN = /<!-- cmp-e2e-gate:note -->\n\*\*Last action:\*\* (.*)/;
const CASE_PREFIX = 'case ';
const RUN_URL_PATTERN = /\/actions\/runs\/(\d+)/;

const ACTIONS = {
  run: '▶️ **Run all cases on QA**',
  rerun_failed: '🔁 **Re-run failed and cancelled cases**',
  cancel: '⏹️ **Cancel the run**',
  skip: '⏭️ **Skip the QA run** for this commit',
};

// `done` is the action that produced the phase; `unavailable` explains every action that cannot be ticked.
const PHASES = {
  Waiting: {
    state: 'pending',
    title: '⏸️ Waiting for a QA run',
    unavailable: { rerun_failed: 'nothing has run yet', cancel: 'nothing is running' },
  },
  Running: {
    state: 'pending',
    title: '⏳ Running on QA',
    done: 'run',
    unavailable: { run: 'running now', rerun_failed: 'cancel the run first', skip: 'cancel the run first' },
  },
  Passed: {
    state: 'success',
    title: '✅ Passed',
    unavailable: { rerun_failed: 'no failed cases', cancel: 'nothing is running', skip: 'not needed, every case passed' },
  },
  Failed: {
    state: 'failure',
    title: '❌ Failed',
    unavailable: { cancel: 'nothing is running' },
  },
  Cancelled: {
    state: 'pending',
    title: '⏹️ Cancelled',
    done: 'cancel',
    unavailable: { cancel: 'already cancelled' },
  },
  Skipped: {
    state: 'success',
    title: '⏭️ Skipped',
    done: 'skip',
    unavailable: { rerun_failed: 'skipped; run all cases to test', cancel: 'nothing is running', skip: 'already skipped' },
  },
};

function available(phase) {
  return Object.keys(ACTIONS).filter((id) => !(id in PHASES[phase].unavailable));
}

function actionLine(phase, id) {
  const reason = PHASES[phase].unavailable[id];
  if (!reason) {
    return `- [ ] <!-- action:${id} --> ${ACTIONS[id]}`;
  }
  const mark = PHASES[phase].done === id ? '✔️' : '🚫';
  return `${mark} ${plain(ACTIONS[id])}: ${reason}.`;
}

const RESULTS = {
  success: '✅ Passed',
  failure: '❌ Failed',
  cancelled: '⏹️ Cancelled',
};

function plain(label) {
  return label.replace(/\*\*/g, '');
}

function sectionOf(body) {
  const start = body.indexOf(START);
  const end = body.indexOf(END);
  return start >= 0 && end > start ? body.slice(start, end + END.length) : '';
}

function tickedActions(body) {
  const section = sectionOf(body || '');
  return Object.keys(ACTIONS).filter((id) => new RegExp(`- \\[[xX]\\] <!-- action:${id} -->`).test(section));
}

function replaceSection(body, section) {
  const current = sectionOf(body);
  if (current) {
    return body.replace(current, section);
  }
  return `${body.trimEnd()}\n\n${section}\n`;
}

async function latestCases(github, context, runId) {
  const jobs = await github.paginate(github.rest.actions.listJobsForWorkflowRun, {
    ...context.repo,
    run_id: runId,
    filter: 'all',
    per_page: 100,
  });
  const latest = new Map();
  for (const job of jobs) {
    if (!job.name.startsWith(CASE_PREFIX) || job.conclusion === 'skipped') {
      continue;
    }
    const seen = latest.get(job.name);
    if (!seen || job.run_attempt > seen.run_attempt || (job.run_attempt === seen.run_attempt && job.id > seen.id)) {
      latest.set(job.name, job);
    }
  }
  return [...latest.values()].sort((first, second) => first.name.localeCompare(second.name));
}

function resultOf(cases) {
  const passed = cases.filter((job) => job.conclusion === 'success').length;
  const failed = cases.filter((job) => job.conclusion === 'failure').length;
  const unfinished = cases.length - passed - failed;
  if (!cases.length || unfinished) {
    return ['Cancelled', `${passed} passed, ${failed} failed, ${unfinished} did not finish.`];
  }
  if (failed) {
    return ['Failed', `${failed} of ${cases.length} QA cases failed.`];
  }
  return ['Passed', `all ${cases.length} QA cases passed.`];
}

// The commit status is the gate's only stored state; the description is rendered from it.
// Reading a status right after writing it can return the previous one, so writers pass theirs in.
async function loadLive(github, context, sha, written = null) {
  let status = written;
  if (!status) {
    const { data } = await github.rest.repos.getCombinedStatusForRef({ ...context.repo, ref: sha, per_page: 100 });
    status = data.statuses.find((item) => item.context === STATUS_CONTEXT) || null;
  }
  const statusPhase = status && PHASES[status.description.split(':')[0]] ? status.description.split(':')[0] : '';
  const match = status && status.target_url ? status.target_url.match(RUN_URL_PATTERN) : null;
  let run = null;
  let cases = [];
  if (match) {
    ({ data: run } = await github.rest.actions.getWorkflowRun({ ...context.repo, run_id: Number(match[1]) }));
    cases = await latestCases(github, context, run.id);
  }
  // The report job is the last job of its run, so that run is effectively finished.
  const reporting = Boolean(run) && run.id === context.runId && process.env.GITHUB_JOB === 'report';
  const running = Boolean(run) && run.status !== 'completed' && !reporting;
  let phase = statusPhase || 'Waiting';
  let text = status ? status.description : '';
  if (phase === 'Running' && run && !running) {
    // The run ended without reporting, so show what it actually did.
    const [derived, detail] = resultOf(cases);
    phase = derived;
    text = `${derived}: ${detail}`;
  }
  return { statusPhase, phase, text, run, cases, running };
}

async function setStatus(github, context, sha, phase, text, targetUrl) {
  const { data } = await github.rest.repos.createCommitStatus({
    ...context.repo,
    sha,
    state: PHASES[phase].state,
    context: STATUS_CONTEXT,
    description: `${phase}: ${text}`.replace(/@/g, '').slice(0, 140),
    target_url: targetUrl || context.payload.pull_request.html_url,
  });
  return data;
}

function caseLabel(job) {
  if (job.status === 'completed') {
    return RESULTS[job.conclusion] || job.conclusion;
  }
  return job.status === 'in_progress' ? '⏳ Running' : '🕓 Queued';
}

function render(sha, live, note) {
  const phase = PHASES[live.phase];
  const runLink = live.run
    ? `[#${live.run.run_number}, attempt ${live.run.run_attempt}](${live.run.html_url})${live.running ? ' (in progress)' : ''}`
    : 'none yet';
  const lines = [
    START,
    `### CMP e2e QA gate: ${phase.title}`,
    '',
    `**Commit:** \`${sha.slice(0, 7)}\` · **QA run:** ${runLink}`,
  ];
  if (live.text) {
    lines.push('', `> ${live.text}`);
  }
  if (live.cases.length) {
    lines.push('', '| Case | Result |', '| --- | --- |');
    lines.push(...live.cases.map((job) => `| [${job.name.slice(CASE_PREFIX.length)}](${job.html_url}) | ${caseLabel(job)} |`));
  }
  lines.push(
    '',
    '**Actions:** tick one. Every tick resets once the gate handles it.',
    // Separate blocks keep the unavailable lines from becoming bulleted list items.
    ...Object.keys(ACTIONS).flatMap((id) => ['', actionLine(live.phase, id)]),
  );
  if (note) {
    // A line that starts with an HTML comment is shown as raw HTML, so the marker gets its own line.
    lines.push('', NOTE_MARKER, `**Last action:** ${note}`);
  }
  lines.push(END);
  return lines.join('\n');
}

async function writeSection(github, context, sha, note, written = null) {
  const number = context.payload.pull_request.number;
  const live = await loadLive(github, context, sha, written);
  const { data: pr } = await github.rest.pulls.get({ ...context.repo, pull_number: number });
  if (pr.head.sha !== sha) {
    console.log(`Commit ${sha} is no longer the head of PR #${number}; leaving the description alone.`);
    return;
  }
  const body = pr.body || '';
  const kept = (sectionOf(body).match(NOTE_PATTERN) || [])[1] || '';
  const stamped = note ? `${note} _(${new Date().toISOString().slice(11, 19)} UTC)_` : kept;
  await github.rest.pulls.update({
    ...context.repo,
    pull_number: number,
    body: replaceSection(body, render(sha, live, stamped)),
  });
}

async function waitForRun(github, context, runId, done, seconds) {
  for (let waited = 0; waited < seconds; waited += 3) {
    const { data: run } = await github.rest.actions.getWorkflowRun({ ...context.repo, run_id: runId });
    if (done(run)) {
      return run;
    }
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  return null;
}

async function cancelOutdatedRuns(github, context, sha) {
  const { data: current } = await github.rest.actions.getWorkflowRun({ ...context.repo, run_id: context.runId });
  const runs = await github.paginate(github.rest.actions.listWorkflowRuns, {
    ...context.repo,
    workflow_id: current.workflow_id,
    event: 'pull_request',
    branch: context.payload.pull_request.head.ref,
    per_page: 100,
  });
  for (const run of runs) {
    if (run.id !== context.runId && run.head_sha !== sha && run.status !== 'completed') {
      console.log(`Cancelling ${run.html_url} for outdated commit ${run.head_sha}.`);
      await github.rest.actions.cancelWorkflowRun({ ...context.repo, run_id: run.id });
    }
  }
}

// Returns true when this workflow run should go on to run every case.
async function control(github, context) {
  const pr = context.payload.pull_request;
  const sha = pr.head.sha;
  const event = context.payload.action;
  if (['opened', 'reopened', 'synchronize'].includes(event)) {
    await cancelOutdatedRuns(github, context, sha);
    const live = await loadLive(github, context, sha);
    const written = live.statusPhase
      ? null
      : await setStatus(github, context, sha, 'Waiting', 'tick Run all cases on QA in the PR description, or skip.', '');
    await writeSection(github, context, sha, `new commit \`${sha.slice(0, 7)}\`; the gate starts over.`, written);
    return false;
  }
  const changes = context.payload.changes || {};
  if (event !== 'edited' || !changes.body) {
    return false;
  }
  const before = tickedActions(changes.body.from);
  const ticked = tickedActions(pr.body).filter((id) => !before.includes(id));
  if (!ticked.length) {
    console.log('No new tick in this edit.');
    return false;
  }
  const actor = context.payload.sender.login;
  if (ticked.length > 1) {
    await writeSection(github, context, sha, `${actor} ticked several actions at once; tick one at a time. Nothing changed.`);
    return false;
  }
  const action = ticked[0];
  const label = `**${plain(ACTIONS[action])}**`;
  const live = await loadLive(github, context, sha);
  const runLink = live.run ? `[the QA run](${live.run.html_url})` : 'the QA run';
  if (live.running && action !== 'cancel') {
    await writeSection(github, context, sha, `${actor} ticked ${label}, but ${runLink} is still running. Cancel it first.`);
    return false;
  }
  if (!live.running && action === 'cancel') {
    await writeSection(github, context, sha, `${actor} ticked ${label}, but nothing is running.`);
    return false;
  }
  if (!available(live.phase).includes(action)) {
    await writeSection(github, context, sha, `${actor} ticked ${label}, but ${PHASES[live.phase].unavailable[action]}.`);
    return false;
  }
  if (action === 'skip' && actor === pr.user.login && process.env.ALLOW_SELF_PASS !== 'true') {
    await writeSection(github, context, sha, `${actor} opened this PR, so someone else has to skip the QA run.`);
    return false;
  }
  if (action === 'run') {
    const runUrl = `${context.serverUrl}/${context.repo.owner}/${context.repo.repo}/actions/runs/${context.runId}`;
    const written = await setStatus(github, context, sha, 'Running', `all cases, started by ${actor}.`, runUrl);
    await writeSection(github, context, sha, `${actor} started all cases.`, written);
    return true;
  }
  if (action === 'rerun_failed') {
    const written = await setStatus(github, context, sha, 'Running', `failed and cancelled cases, re-run by ${actor}.`, live.run.html_url);
    await github.rest.actions.reRunWorkflowFailedJobs({ ...context.repo, run_id: live.run.id });
    await waitForRun(github, context, live.run.id, (run) => run.status !== 'completed', 30);
    await writeSection(github, context, sha, `${actor} re-ran the failed and cancelled cases.`, written);
    return false;
  }
  if (action === 'cancel') {
    await github.rest.actions.cancelWorkflowRun({ ...context.repo, run_id: live.run.id });
    const finished = await waitForRun(github, context, live.run.id, (run) => run.status === 'completed', 120);
    if (!finished) {
      await writeSection(github, context, sha, `${actor} asked to cancel ${runLink}, but it has not stopped yet.`);
      return false;
    }
    const [result, detail] = resultOf(await latestCases(github, context, live.run.id));
    const phase = finished.conclusion === 'cancelled' ? 'Cancelled' : result;
    const written = await setStatus(github, context, sha, phase, phase === 'Cancelled' ? `by ${actor}. ${detail}` : detail, live.run.html_url);
    await writeSection(github, context, sha, `${actor} cancelled ${runLink}.`, written);
    return false;
  }
  const written = await setStatus(github, context, sha, 'Skipped', `by ${actor} without running the cases.`, live.run ? live.run.html_url : '');
  await writeSection(github, context, sha, `${actor} skipped the QA run.`, written);
  return false;
}

async function refresh(github, context) {
  await writeSection(github, context, context.payload.pull_request.head.sha, '');
}

async function report(github, context) {
  const sha = context.payload.pull_request.head.sha;
  const live = await loadLive(github, context, sha);
  let written = null;
  if (live.statusPhase === 'Running' && live.run && live.run.id === context.runId) {
    const [phase, detail] = resultOf(live.cases);
    written = await setStatus(github, context, sha, phase, detail, live.run.html_url);
  }
  await writeSection(github, context, sha, '', written);
}

module.exports = { control, refresh, report };
