import { button, heading, keySequence, localDate, node, table } from './dom.js';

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

export async function renderOverview(context) {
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
