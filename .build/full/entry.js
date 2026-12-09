class ApiError extends Error {
  constructor(response, payload) {
    super(payload?.message ?? '工作台请求失败');
    this.status = response.status;
    this.code = payload?.code;
    this.details = payload?.details;
  }
}

async function request(path, body, signal) {
  const response = await fetch(path, {
    signal,
    ...(body === undefined ? {} : {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  });
  const payload = await response.json();
  if (!response.ok) throw new ApiError(response, payload);
  return payload;
}

function clientFor(id, signal) {
  const base = '/api/profiles/' + encodeURIComponent(id);
  return {
    read: version => request(base + (version === undefined ? '' : '?version=' + encodeURIComponent(version)), undefined, signal),
    history: () => request(base + '/history', undefined, signal),
    preview: body => request(base + '/preview', body, signal),
    publish: body => request(base + '/publish', body, signal),
    trial: body => request(base + '/trial', body, signal),
    migration: body => request(base + '/migration', body, signal),
    migrationTrial: body => request(base + '/migration-trial', body, signal),
    migrationPublish: body => request(base + '/migration-publish', body, signal),
    exportUrl: version => base + '/export?version=' + encodeURIComponent(version),
  };
}

const getCatalog = signal => request('/api/catalog', undefined, signal);
const getProfiles = signal => request('/api/profiles', undefined, signal);
const getHistory = (id, signal) =>
  request('/api/profiles/' + encodeURIComponent(id) + '/history', undefined, signal);

function node(tag, properties = {}, ...content) {
  const element = document.createElement(tag);
  for (const [property, value] of Object.entries(properties)) {
    if (property === 'className') element.className = value;
    else if (property.startsWith('on')) element.addEventListener(property.slice(2), value);
    else if (property !== 'list' && property in element) element[property] = value;
    else element.setAttribute(property, value);
  }
  element.append(...content.flat().filter(value => value !== null && value !== undefined));
  return element;
}

const heading = (title, detail) => node('header', { className: 'section-heading' },
  node('h2', {}, title),
  detail ? node('p', {}, detail) : null,
);

function select(label, options, value) {
  const field = node('select', { 'aria-label': label },
    options.map(option => node('option', { value: option.id }, option.label)));
  field.value = String(value);
  return field;
}

function table(headers, rows) {
  return node('div', { className: 'table-scroll' },
    node('table', {},
      node('thead', {}, node('tr', {}, headers.map(header => node('th', { scope: 'col' }, header)))),
      node('tbody', {}, rows.map(row => node('tr', {}, row.map(cell => node('td', {}, cell))))),
    ),
  );
}

function keySequence(sequence) {
  return node('span', { className: 'sequence' }, sequence.map(stroke => node('kbd', {}, stroke)));
}

const field = (label, input) => node('label', { className: 'field' }, node('span', {}, label), input);
const button = (label, click, className = '') => node('button', { type: 'button', onclick: click, className }, label);

function reportError(element, error) {
  element.replaceChildren(node('p', { className: 'notice error', role: 'alert' }, error.message));
  if (Array.isArray(error.details)) {
    element.append(node('ul', { className: 'notice error' },
      error.details.map(issue => node('li', {}, issue.rows.join(' / ') + ' · ' + issue.message))));
  }
}

function localDate(timestamp) {
  return new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(timestamp));
}

const decisionLabels = {
  keep: '沿用',
  remap: '换键',
  retire: '结束使用',
};

function migrationSummary(record) {
  if (!record.migration) return record.note;
  const decisions = record.migration.decisions;
  const counts = ['keep', 'remap', 'retire'].map(decision =>
    decisions.filter(item => item.decision === decision).length);
  return record.note + ' · 由 ' + record.migration.source.label + ' v' + record.migration.source.version +
    ' 迁移（沿用 ' + counts[0] + ' · 换键 ' + counts[1] + ' · 结束 ' + counts[2] + '）';
}

function migrationTable(version, labels) {
  const decisions = version.migration?.decisions ?? [];
  return table(
    ['来源动作', '来源组合', '决定', '目标组合', '目标绑定'],
    decisions.map(decision => [
      labels.action(decision.action) + ' · ' + labels.scope(decision.scope),
      decision.sourceSequence.length ? keySequence(decision.sourceSequence) : '—',
      decisionLabels[decision.decision] ?? decision.decision,
      decision.sequence.length ? keySequence(decision.sequence) : '—',
      decision.targetId + (decision.replaced.length ? ' · 替换 ' + decision.replaced.join(' / ') : ''),
    ]),
  );
}

async function renderOverview(context) {
  const { profile, api, openTrial, labels } = context;
  const history = await api.history();
  if (!context.active()) return;
  const { version } = profile;
  const links = node('div', { className: 'actions' },
    button('用此版本试按', () => openTrial(version.number)),
    button('从其他正式版本迁移', () => context.openMigration(version.number)),
    node('a', { className: 'button-link', href: api.exportUrl(version.number), download: '' }, '导出配置'),
  );
  const profileTable = table(
    ['动作', '生效场景', '物理键序列'],
    version.snapshot.bindings.map(binding => [
      labels.action(binding.action),
      labels.scope(binding.scope),
      keySequence(binding.sequence),
    ]),
  );
  const historyTable = table(
    ['版本', '发布时间', '说明', '配列', '导出'],
    history.map(record => [
      'v' + record.number,
      localDate(record.timestamp),
      migrationSummary(record),
      labels.device(record.device),
      node('a', { href: api.exportUrl(record.number), download: '' }, '导出 v' + record.number),
    ]),
  );
  context.mount.replaceChildren(
    heading('当前正式配置', '组合等待 ' + version.snapshot.gap + ' 毫秒'),
    links,
    version.snapshot.bindings.length ? profileTable : node('p', { className: 'notice' }, '此版本没有快捷绑定'),
    version.migration ? heading('本次迁移记录',
      '来源 ' + version.migration.source.label + ' v' + version.migration.source.version) : null,
    version.migration ? migrationTable(version, labels) : null,
    heading('发布记录'),
    historyTable,
  );
}

const views = {
  overview: async () => ({ render: renderOverview }),
  editor: () => Promise.resolve().then(function () { return editor; }),
  trial: () => Promise.resolve().then(function () { return trialView; }),
  migration: () => Promise.resolve().then(function () { return migrationView; }),
};

const sidebar = document.querySelector('#profiles');
const title = document.querySelector('#profile-title');
const subtitle = document.querySelector('#profile-subtitle');
const status = document.querySelector('#status');
const navigation = document.querySelector('#navigation');
const mount = document.querySelector('#view');
const drafts = new Map();
let controller;
let catalog;
let currentId;
let currentView = 'overview';
let trialVersion;
let trialDraft = false;
let migrationBaseline;
let migrationTrialBody;
let migrationDraft;

function labelFor(list, id) {
  return list.find(value => value.id === id)?.label ?? id;
}

function renderSidebar(profiles) {
  sidebar.replaceChildren(...profiles.map(profile => {
    const choose = button(profile.label, () => {
      currentId = profile.id;
      trialVersion = undefined;
      trialDraft = false;
      migrationTrialBody = undefined;
      migrationDraft = undefined;
      migrationBaseline = undefined;
      show('overview');
    }, 'profile-choice');
    choose.setAttribute('aria-current', String(profile.id === currentId));
    choose.append(node('span', {}, 'v' + profile.head + ' · ' + profile.count + ' 项绑定'));
    return choose;
  }));
}

function openTrial(version, draft = false) {
  trialVersion = version;
  trialDraft = draft;
  return show('trial');
}

function openMigration(version) {
  migrationBaseline = version;
  return show('migration');
}

function openMigrationTrial(body) {
  migrationTrialBody = body;
  return show('trial');
}

async function show(view) {
  controller?.abort();
  controller = new AbortController();
  const signal = controller.signal;
  currentView = view;
  const active = () => !signal.aborted;
  const api = clientFor(currentId, signal);
  const id = currentId;
  status.textContent = '正在加载';
  mount.replaceChildren();
  for (const item of navigation.querySelectorAll('button')) {
    item.setAttribute('aria-pressed', String(item.dataset.view === view));
  }
  try {
    const [profiles, profile, module] = await Promise.all([
      getProfiles(signal),
      api.read(),
      views[view](),
    ]);
    if (!active()) return;
    title.textContent = profile.label;
    subtitle.textContent = 'v' + profile.version.number + ' · ' + labelFor(catalog.devices, profile.version.snapshot.device);
    renderSidebar(profiles);
    const viewContext = {
      mount,
      api,
      catalog,
      profile,
      active,
      draft: drafts.get(id),
      draftTrial: trialDraft,
      trialVersion,
      migrationBaseline,
      migrationTrial: migrationTrialBody,
      migrationDraft,
      signal,
      labels: {
        action: action => labelFor(catalog.actions, action),
        scope: scope => labelFor(catalog.scopes, scope),
        device: device => labelFor(catalog.devices, device),
      },
      saveDraft: draft => drafts.set(id, draft),
      forgetDraft: () => drafts.delete(id),
      openTrial,
      openMigration,
      openMigrationTrial,
      rememberMigrationBaseline: version => { migrationBaseline = version; },
      rememberMigrationDraft: draft => { migrationDraft = draft; },
      published: () => show('overview'),
    };
    await module.render(viewContext);
    if (!active()) return;
    status.textContent = '';
    mount.dataset.view = view;
    performance.mark('workbench:' + view + ':ready');
  } catch (error) {
    if (!active()) return;
    status.textContent = '';
    reportError(mount, error);
  }
}

navigation.addEventListener('click', event => {
  const view = event.target.closest('button')?.dataset.view;
  if (view && currentId && view !== currentView) {
    trialVersion = undefined;
    trialDraft = false;
    if (view !== 'migration') migrationTrialBody = undefined;
    show(view);
  }
});

try {
  const [masterCatalog, profiles] = await Promise.all([getCatalog(), getProfiles()]);
  catalog = masterCatalog;
  currentId = profiles[0]?.id;
  if (currentId) await show('overview');
  else status.textContent = '没有可用档案';
} catch (error) {
  reportError(mount, error);
}

function makeDraft(profile) {
  return {
    base: profile.version.number,
    snapshot: structuredClone(profile.version.snapshot),
    note: '',
  };
}

function issueList$1(title, issues, kind) {
  if (!issues.length) return null;
  return node('div', { className: 'notice ' + kind },
    node('h3', {}, title),
    node('ul', {}, issues.map(issue =>
      node('li', {}, (issue.rows.length ? issue.rows.join(' / ') + ' · ' : '') + issue.message))),
  );
}

function showReview(target, review) {
  const changes = review.changes;
  target.replaceChildren(...[
    review.stale ? node('p', { className: 'notice error' },
      '编辑基线 v' + review.base + '，当前正式版 v' + review.head) : null,
    issueList$1('阻塞问题', review.blockers, 'error'),
    issueList$1('需要确认的等待', review.warnings, 'warning'),
    changes ? node('p', { className: 'notice' },
      changes.added.length + ' 项新增 · ' + changes.changed.length + ' 项修改 · ' +
      changes.removed.length + ' 项删除' + (changes.device ? ' · 更换配列' : '') +
      (changes.gap ? ' · 更新等待时间' : '')) : null,
  ].filter(Boolean));
}

function rowRecord(binding, index, context, refresh, remove, device) {
  const action = select('动作 ' + binding.id, context.catalog.actions, binding.action);
  const scope = select('场景 ' + binding.id, context.catalog.scopes, binding.scope);
  const sequence = node('input', {
    'aria-label': '序列 ' + binding.id,
    size: 30,
    value: binding.sequence.join(' '),
    list: 'device-key-codes',
  });
  const keyList = index === 0 ? node('datalist', { id: 'device-key-codes' },
    device.codes.map(code => node('option', { value: code }))) : null;
  action.addEventListener('change', () => {
    binding.action = action.value;
    refresh();
  });
  scope.addEventListener('change', () => {
    binding.scope = scope.value;
    refresh();
  });
  sequence.addEventListener('input', () => {
    binding.sequence = sequence.value.trim().split(/\s+/).filter(Boolean);
    refresh();
  });
  return [binding.id, action, scope, node('div', {}, sequence, keyList), button('删除 ' + binding.id, remove)];
}

function render$2(context) {
  let draft = context.draft ?? makeDraft(context.profile);
  let epoch = 0;
  let pending = false;
  const { mount, api, catalog, profile } = context;
  const review = node('div', { id: 'review-result', role: 'status', 'aria-live': 'polite' });
  const editorTable = node('div');
  const baseStatus = node('p', { className: 'notice', id: 'draft-base' });
  const device = select('物理配列', catalog.devices, draft.snapshot.device);
  const gap = node('input', { type: 'number', min: 200, max: 2000, step: 10, value: draft.snapshot.gap });
  const note = node('input', { type: 'text', maxLength: 200, value: draft.note, placeholder: '说明本次修改的用途' });
  const release = button('发布正式版本', publish, 'primary');
  const preview = button('校验变更', validate);
  const sandbox = button('试按当前草稿', () => context.openTrial(draft.base, true));
  const add = button('添加绑定', addBinding);

  function invalidate() {
    epoch++;
    context.saveDraft(draft);
    review.replaceChildren();
    release.disabled = true;
    sandbox.disabled = true;
  }

  function updateTable() {
    const selected = catalog.devices.find(item => item.id === draft.snapshot.device);
    editorTable.replaceChildren(table(['标识', '动作', '场景', '物理键序列', '操作'],
      draft.snapshot.bindings.map((binding, index) => rowRecord(binding, index, context, invalidate, () => {
        if (pending) return;
        draft.snapshot.bindings.splice(index, 1);
        invalidate();
        updateTable();
      }, selected))));
    add.disabled = pending || draft.snapshot.bindings.length >= catalog.limits.rows;
  }

  function addBinding() {
    const known = new Set(draft.snapshot.bindings.map(binding => binding.id));
    let number = 1;
    while (known.has('custom-' + number)) number++;
    draft.snapshot.bindings.push({
      id: 'custom-' + number,
      action: catalog.actions[0].id,
      scope: 'write',
      sequence: [],
    });
    invalidate();
    updateTable();
  }

  function updateBase() {
    baseStatus.textContent = '编辑基线 v' + draft.base + (draft.base !== profile.version.number
      ? ' · 当前正式版 v' + profile.version.number : '');
  }

  function reset() {
    draft = makeDraft(profile);
    device.value = draft.snapshot.device;
    gap.value = draft.snapshot.gap;
    note.value = draft.note;
    invalidate();
    updateBase();
    updateTable();
  }

  async function validate() {
    const revision = ++epoch;
    preview.disabled = true;
    release.disabled = true;
    sandbox.disabled = true;
    try {
      const result = await api.preview({ base: draft.base, draft: draft.snapshot });
      if (!context.active() || revision !== epoch) return;
      showReview(review, result);
      release.disabled = !result.compatible || !result.changed || result.stale;
      sandbox.disabled = !result.compatible;
    } catch (error) {
      if (context.active() && revision === epoch) reportError(review, error);
    } finally {
      if (context.active()) preview.disabled = pending;
    }
  }

  async function publish() {
    pending = true;
    const group = mount.querySelector('fieldset');
    group.disabled = true;
    try {
      await api.publish({ base: draft.base, draft: draft.snapshot, note: draft.note });
      context.forgetDraft();
      if (context.active()) await context.published();
    } catch (error) {
      if (context.active()) {
        reportError(review, error);
        release.disabled = error.code !== 'note';
      }
    } finally {
      pending = false;
      group.disabled = false;
    }
  }

  device.addEventListener('change', () => {
    draft.snapshot.device = device.value;
    invalidate();
    updateTable();
  });
  gap.addEventListener('input', () => {
    draft.snapshot.gap = gap.value === '' ? null : Number(gap.value);
    invalidate();
  });
  note.addEventListener('input', () => {
    draft.note = note.value;
    context.saveDraft(draft);
  });

  updateBase();
  updateTable();
  invalidate();
  mount.replaceChildren(
    heading('编辑物理键绑定', '组合以空格隔开，修饰键和物理键以 + 相连'),
    baseStatus,
    node('fieldset', {},
      node('div', { className: 'fields' },
        field('物理配列', device), field('组合等待毫秒数', gap),
        button('从当前正式版重开', reset)),
      editorTable,
      node('div', { className: 'actions' }, add, preview, sandbox),
      field('发布说明', note),
      review,
      node('div', { className: 'actions' }, release),
    ),
  );
}

var editor = /*#__PURE__*/Object.freeze({
  __proto__: null,
  render: render$2
});

const reasons = {
  complete: '序列完成',
  timeout: '等待结束',
  'different-key': '输入了其他键',
  scope: '切换场景',
  cancel: '取消试按',
};

function parseLine(line, index) {
  const match = line.trim().match(/^(\d+)\s+(\S+)$/);
  if (!match) throw new Error('第 ' + (index + 1) + ' 行需要毫秒数和一个事件');
  const time = Number(match[1]);
  const token = match[2];
  if (token === 'wait' || token === 'cancel') return { time, type: token };
  if (token.startsWith('@')) return { time, type: 'scope', scope: token.slice(1) };
  if (token.startsWith('~')) return { time, type: 'key', stroke: token.slice(1), repeat: true };
  return { time, type: 'key', stroke: token };
}

function parseEvents(value) {
  const events = [];
  for (const [index, line] of value.split('\n').entries()) {
    if (line.trim()) events.push(parseLine(line, index));
  }
  return events;
}

function outcomeCells(entry, labels) {
  const strokes = entry.sequence ?? [entry.stroke];
  return [
    entry.time + ' ms',
    labels.scope(entry.scope),
    keySequence(strokes),
    entry.type === 'action' ? labels.action(entry.action) : entry.type === 'discard' ? '取消待定序列' : '无匹配',
    reasons[entry.reason] ?? '',
  ];
}

function showReport(report, labels) {
  const source = report.source === 'draft' ? '基于 v' + report.version + ' 的草稿'
    : report.source === 'migration' ? '迁移候选 · 目标 v' + report.version + ' · 来源 v' + report.sourceVersion
      : '正式版 v' + report.version;
  const pending = report.pending;
  return node('section', { 'aria-label': '试按结果' },
    heading(source, '结束场景 ' + labels.scope(report.finalScope) + ' · 时钟 ' + report.clock + ' ms'),
    report.outcomes.length
      ? table(['时间', '场景', '组合', '动作', '原因'], report.outcomes.map(entry => outcomeCells(entry, labels)))
      : node('p', { className: 'notice' }, '尚未产生动作'),
    pending ? node('p', { className: 'notice warning' },
      '待定 ', keySequence(pending.sequence), ' · 等待至 ' + pending.expires + ' ms',
      pending.action ? ' · 超时触发 ' + labels.action(pending.action) : null) : null,
  );
}

async function render$1(context) {
  const profiles = await context.api.history();
  if (!context.active()) return;
  const choices = context.migrationTrial
    ? [{ id: 'migration', label: '迁移候选 · 目标 v' + context.migrationTrial.base }]
    : profiles.map(profile => ({ id: profile.number, label: '正式版 v' + profile.number }));
  if (context.draft) choices.unshift({ id: 'draft', label: '编辑草稿 · v' + context.draft.base });
  const chosen = context.migrationTrial ? 'migration'
    : context.draftTrial ? 'draft' : context.trialVersion ?? context.profile.version.number;
  const source = select('试按来源', choices, chosen);
  if (context.migrationTrial) source.disabled = true;
  const scope = select('起始场景', context.catalog.scopes.filter(item => item.id !== 'all'), 'write');
  const sample = select('试按样例', context.catalog.trials, context.catalog.trials[0].id);
  const input = node('textarea', { 'aria-label': '试按序列', rows: 7, maxLength: 16000 });
  const result = node('div', { id: 'trial-result', role: 'status' });
  const launch = button('回放试按', play, 'primary');
  let revision = 0;

  function invalidate() {
    revision++;
    result.replaceChildren();
  }

  function useSample() {
    const fixture = context.catalog.trials.find(candidate => candidate.id === sample.value);
    scope.value = fixture.scope;
    input.value = fixture.text;
    invalidate();
  }

  async function play() {
    const requestRevision = ++revision;
    launch.disabled = true;
    try {
      const body = { scope: scope.value, events: parseEvents(input.value) };
      let report;
      if (context.migrationTrial) {
        report = await context.api.migrationTrial({ ...context.migrationTrial, ...body });
      } else {
        if (source.value === 'draft') {
          body.version = context.draft.base;
          body.draft = context.draft.snapshot;
        } else {
          body.version = Number(source.value);
        }
        report = await context.api.trial(body);
      }
      if (context.active() && revision === requestRevision) result.replaceChildren(showReport(report, context.labels));
    } catch (error) {
      if (context.active() && revision === requestRevision) reportError(result, error);
    } finally {
      launch.disabled = false;
    }
  }

  useSample();
  for (const control of [source, scope, input]) control.addEventListener('input', invalidate);
  sample.addEventListener('change', useSample);
  context.mount.replaceChildren(
    heading('试按回放', '以相对时间录入测试事件。试按使用这里的序列，不读取实际键盘记录。'),
    node('div', { className: 'fields' }, field('来源', source), field('起始场景', scope), field('样例', sample)),
    field('试按事件', input),
    node('p', { className: 'muted' }, '每行输入相对毫秒数和事件。用 @layout 切换场景，wait 等待，cancel 取消，~ 标记长按产生的重复事件。'),
    node('div', { className: 'actions' }, launch),
    result,
  );
}

var trialView = /*#__PURE__*/Object.freeze({
  __proto__: null,
  render: render$1
});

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

var migrationView = /*#__PURE__*/Object.freeze({
  __proto__: null,
  render: render
});
