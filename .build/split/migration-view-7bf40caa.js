import { g as getProfiles, a as getHistory, h as heading, n as node, s as select, b as button, r as reportError, t as table, k as keySequence } from './entry.js';

const statusLabels = {
  applicable: '原动作仍适用',
  reused: '目标已有相同绑定',
  conflict: '需要处理目标冲突',
  unavailable: '目标没有这些键',
};
const STATUS_ORDER = ['conflict', 'unavailable', 'applicable', 'reused'];

function issueList(title, issues, kind) {
  if (!issues.length) return null;
  return node('div', { className: 'notice ' + kind },
    node('h3', {}, title),
    node('ul', {}, issues.map(issue =>
      node('li', {}, (issue.rows.length ? issue.rows.join(' / ') + ' · ' : '') + issue.message))),
  );
}

function findingCell(finding, labels) {
  if (!finding) return '—';
  return labels.action(finding.action) + ' · ' + labels.scope(finding.scope) + ' · ' +
    keySequence(finding.sequence);
}

async function render(context) {
  const [profiles, targetHistory] = await Promise.all([getProfiles(context.signal), context.api.history()]);
  if (!context.active()) return;
  const target = context.profile.id;
  const self = context.profile.version.number;
  const sourceChoices = [];
  for (const profile of profiles) {
    if (profile.id === target) continue;
    const history = await getHistory(profile.id, context.signal);
    for (const record of history) {
      sourceChoices.push({
        id: profile.id + ':' + record.number,
        label: profile.label + ' v' + record.number + ' · ' + record.count + ' 项 · ' + record.note,
        source: profile.id,
        version: record.number,
      });
    }
  }
  if (!context.active()) return;
  const baselines = [
    { id: 'head', label: '当前正式 v' + self },
    ...targetHistory.filter(record => record.number !== self)
      .map(record => ({ id: 'v' + record.number, label: 'v' + record.number }),
      ),
  ];
  if (!sourceChoices.length) {
    context.mount.replaceChildren(
      heading('从正式版本迁移', '迁移来源必须是其他档案的正式版本'),
      node('p', { className: 'notice warning' }, '目前没有可用的来源正式版本。'),
    );
    return;
  }
  const initialBaseline = context.migrationBaseline === undefined ? 'head' : 'v' + context.migrationBaseline;
  const sourceSelect = select('迁移来源', sourceChoices, sourceChoices[0].id);
  const baselineSelect = select('目标基线', baselines,
    baselines.some(base => base.id === initialBaseline) ? initialBaseline : 'head');
  const note = node('input', { type: 'text', maxLength: 200, placeholder: '说明本次迁移的用途' });
  const decisions = new Map(context.migrationDraft?.decisions ?? []);
  const epoch = { value: 0 };
  if (context.migrationDraft?.note) note.value = context.migrationDraft.note;
  const report = node('div', { id: 'migration-result', role: 'status', 'aria-live': 'polite' });
  const review = button('核对迁移', check);
  const trial = button('试按候选', tryCandidate);
  const publish = button('发布迁移版本', commit, 'primary');
  let plan = null;
  let known = null;

  trial.disabled = true;
  publish.disabled = true;
  note.disabled = true;

  function selectedSource() {
    return sourceChoices.find(choice => choice.id === sourceSelect.value);
  }

  function selectedBase() {
    return baselineSelect.value === 'head' ? self : Number(baselineSelect.value.slice(1));
  }

  function body() {
    const choice = selectedSource();
    const base = selectedBase();
    // Only send rows the editor actually reviewed for this baseline/source; the
    // server re-checks each decision against the current publication anyway.
    const decisionsBody = known && known.base === base
      ? known.items.map(item => decisionFor(item, decisions.get(item.row))).filter(Boolean)
      : [];

    return {
      base,
      from: { id: choice.source, version: choice.version },
      decisions: decisionsBody,
    };
  }

  function decisionFor(item, chosen) {
    if (!chosen || !chosen.decision) return null;
    if (chosen.decision === 'remap' && !(chosen.sequence ?? item.sequence).length) return null;
    return {
      row: item.row,
      action: item.action,
      decision: chosen.decision,
      base: chosen.base ?? known?.base,
      source: chosen.source,
      ...(chosen.decision === 'remap' ? { sequence: chosen.sequence ?? item.sequence } : {}),
      ...(chosen.conflict === 'replace' ? { conflict: 'replace', expect: item.conflicts } : {}),
    };
  }

  function controls(item, labels) {
    // Protected entries read the decision from the shared map per interaction, so
    // a re-render never resets what the editor just chose.
    function chosenNow() {
      let chosen = decisions.get(item.row);
      if (!chosen) {
        chosen = { decision: item.suggestion ?? '', base: plan.base, source: plan.source };
        decisions.set(item.row, chosen);
      }
      return chosen;
    }
    const chosen = chosenNow();

    const choice = select('处理 ' + item.row,
      [{ id: '', label: '需要确认…' }, { id: 'keep', label: '沿用原组合' },
        { id: 'remap', label: '换键' }, { id: 'retire', label: '结束使用' }],
      chosen.decision);
    const sequence = node('input', {
      'aria-label': '换键序列 ' + item.row,
      size: 24,
      value: chosen.sequence ?? item.sequence.join(' '),
      list: 'migration-key-codes',
    });
    sequence.disabled = chosen.decision !== 'remap';
    const replace = node('input', {
      type: 'checkbox',
      'aria-label': '替换目标冲突 ' + item.row,
    });
    // Replacement is only meaningful for a non-retired row; the server verifies
    // that the sequence the editor reviewed is still the one in the target.
    replace.disabled = chosen.decision === 'retire';
    replace.checked = chosen.conflict === 'replace';
    choice.addEventListener('change', () => {
      const current = chosenNow();
      // plan may be invalidated by an earlier edit in this same render pass.
      const stamp = plan ?? known;
      if (stamp) { current.base = stamp.base; current.source = stamp.source; }
      current.decision = choice.value;
      sequence.disabled = choice.value !== 'remap';
      if (choice.value === 'retire') replace.checked = false;
      invalidate();
      schedule();
    });
    sequence.addEventListener('input', () => {
      chosenNow().sequence = sequence.value.trim().split(/\s+/).filter(Boolean);
      invalidate();
      schedule();
    });
    replace.addEventListener('change', () => {
      chosenNow().conflict = replace.checked ? 'replace' : undefined;
      invalidate();
      schedule();
    });
    return node('div', { className: 'migration-choice' }, choice, sequence,
      node('label', {}, replace, ' 替换目标已有绑定'));
  }

  function remember() {
    context.rememberMigrationDraft({
      decisions: [...decisions.entries()],
      note: note.value,
    });
  }

  function invalidate() {
    remember();
    epoch.value++;
    plan = null;
    trial.disabled = true;
    publish.disabled = true;
    note.disabled = true;
  }

  function describe(result, labels) {
    const counts = result.counts;
    const summary = node('p', { className: 'notice' },
      '来源动作 ' + counts.source + ' 项 · 仍适用 ' + counts.applicable + ' 项（目标已有相同绑定 ' +
      counts.reused + ' 项）· 需要换键或结束使用 ' + counts.needDecision + ' 项 · 尚未核对 ' +
      counts.pending + ' 项');
    const device = context.catalog.devices.find(item => item.id === context.profile.version.snapshot.device);
    const rows = result.items.slice().sort((left, right) =>
      STATUS_ORDER.indexOf(left.status) - STATUS_ORDER.indexOf(right.status));
    const planTable = table(
      ['来源动作', '场景', '来源组合', '可用性', '目标现状', '处理'],
      rows.map(item => [
        labels.action(item.action),
        labels.scope(item.scope),
        keySequence(item.sequence),
        statusLabels[item.status] ?? item.status,
        item.target ? findingCell(item.target, labels) : '未占用',
        controls(item),
      ]),
    );
    const sourceNote = result.source ? node('p', { className: 'muted' },
      '来源 ' + result.source.label + ' v' + result.source.version + ' · 目标基线 v' + result.base) : null;

    const choiceList = node('datalist', { id: 'migration-key-codes' },
      (device?.codes ?? []).map(code => node('option', { value: code })));
    const carriedCount = result.decisions.filter(item => item.carriedFrom).length;
    report.replaceChildren(...[
      sourceNote,
      summary,
      carriedCount ? node('p', { className: 'muted' },
        '其中 ' + carriedCount + ' 项沿用了之前来源版本的核对决定（同一动作且组合仍可用）。') : null,
      issueList('阻塞问题', result.blockers, 'error'),
      issueList('需要重新核对', result.rejected, 'warning'),
      issueList('等待时间提示', result.warnings, 'warning'),
      planTable,
      choiceList,
      result.pending.length
        ? node('p', { className: 'notice warning' }, '尚未核对：' + result.pending.join(' / '))
        : node('p', { className: 'notice' }, '全部来源动作已核对。可以试按候选，再发布。'),
    ].filter(Boolean));
    trial.disabled = !result.snapshot;
    publish.disabled = !result.snapshot || !result.complete;
    note.disabled = !result.snapshot || !result.complete;
  }

  async function check() {
    clearTimeout(timer);
    const revision = ++epoch.value;
    review.disabled = true;
    try {
      const result = await context.api.migration(body());
      if (!context.active() || revision !== epoch.value) return;
      plan = result;
      known = result;
      // Server-normalised decisions may refine the controls (for example an
      // unavailable keep becomes an explicit remap), so mirror them locally.
      for (const item of result.items) {
        const chosen = decisions.get(item.row);
        if (!chosen) continue;
        if (item.decision && item.decision !== chosen.decision) chosen.decision = item.decision;
      }
      describe(result, context.labels);
    } catch (error) {
      if (context.active()) reportError(report, error);
    } finally {
      if (context.active()) review.disabled = false;
    }
  }

  let timer = 0;
  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (context.active()) check();
    }, 250);
  }

  async function tryCandidate() {
    if (!plan) return;
    context.rememberMigrationBaseline(selectedBase());
    context.openMigrationTrial({ ...body(), base: selectedBase() });
  }

  async function commit() {
    try {
      if (!note.value.trim()) {
        reportError(report, new Error('发布说明需包含 1 到 200 个字符'));
        return;
      }
      publish.disabled = true;
      await context.api.migrationPublish({ ...body(), note: note.value });
      if (context.active()) await context.published();
    } catch (error) {
      if (context.active()) {
        reportError(report, error);
        publish.disabled = error.code === 'head-moved' || error.code === 'migration-changed' ||
          error.code === 'migration-stale';
      }
    }
  }

  sourceSelect.addEventListener('change', () => {
    // Without the original source stamp the decisions must be reviewed again;
    // the server still accepts old stamps only when the same action and a
    // usable combination are involved.
    for (const chosen of decisions.values()) chosen.source = undefined;
    invalidate();
    report.replaceChildren();
    if (decisions.size) schedule();
  });
  baselineSelect.addEventListener('change', () => {
    decisions.clear();
    known = null;
    invalidate();
    report.replaceChildren();
  });
  context.mount.replaceChildren(
    heading('从正式版本迁移', '逐项核对来源动作，再试按候选'),
    node('div', { className: 'fields' },
      node('label', { className: 'field' }, node('span', {}, '迁移来源'), sourceSelect),
      node('label', { className: 'field' }, node('span', {}, '目标基线'), baselineSelect)),
    node('p', { className: 'muted' },
      '目标档案已有绑定会保留；只有勾选替换时才改写冲突项。未核对的来源动作不能发布。'),
    node('div', { className: 'actions' }, review, trial),
    report,
    node('div', { className: 'actions' }, note, publish),
  );
  note.addEventListener('input', remember);
  if (context.migrationDraft?.decisions?.length) check();
}

export { render };
