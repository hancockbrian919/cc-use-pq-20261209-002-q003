import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planMigration } from '../mapping/migration.js';
import { initialProfiles } from '../workbench/fixtures.js';

const version = (record, number = 1, timestamp = '2026-12-08T08:00:00.000Z') => ({
  id: record.id,
  label: record.label,
  version: { number, timestamp, snapshot: structuredClone(record.profile) },
});

const studio = () => version(initialProfiles[0]);
const portable = () => version(initialProfiles[1]);

const decisions = (base = 1, source = { id: 'studio', version: 1, published: '2026-12-08T08:00:00.000Z' }) => [
  { row: 'open', action: 'open-draft', decision: 'retire', base, source },
  { row: 'save', action: 'save-draft', decision: 'keep', base, source },
  { row: 'notes', action: 'find-note', decision: 'remap', sequence: ['Control+Alt+KeyK'], base, source },
  { row: 'heading', action: 'insert-title', decision: 'remap', sequence: ['Control+Alt+KeyK', 'KeyT'], base, source },
  { row: 'layout', action: 'page-preview', decision: 'remap', sequence: ['Control+Alt+KeyL'], base, source },
  { row: 'grid', action: 'toggle-grid', decision: 'remap', sequence: ['Control+Alt+KeyL', 'KeyG'], base, source },
  { row: 'alignment', action: 'align-items', decision: 'retire', base, source },
  { row: 'next', action: 'next-slide', decision: 'keep', base, source },
  { row: 'previous', action: 'previous-slide', decision: 'keep', base, source },
  { row: 'speaker', action: 'toggle-notes', decision: 'remap', sequence: ['Shift+F1'], base, source },
  { row: 'stop', action: 'end-preview', decision: 'keep', base, source },
];

test('迁移按来源正式版本列出仍适用、需换键或结束使用的动作', () => {
  const plan = planMigration(studio(), portable(), {});
  assert.deepEqual(plan.counts, {
    source: 11, applicable: 8, reused: 4, needDecision: 3, pending: 11, kept: 0, remapped: 0, retired: 0,
  });
  assert.deepEqual(plan.items.filter(item => item.status === 'unavailable').map(item => item.row),
    ['alignment', 'speaker']);
  assert.equal(plan.items.find(item => item.row === 'open').status, 'conflict');
  assert.deepEqual(plan.items.find(item => item.row === 'background') ?? null, null);
  assert.deepEqual(plan.blockers, []);
  assert.equal(plan.snapshot, null);
});

test('来源动作只有在明确沿用、换键或结束使用后才进入候选', () => {
  const skeleton = planMigration(studio(), portable(), {});
  const plan = planMigration(studio(), portable(), { decisions: decisions().slice(0, 4) });
  assert.equal(plan.complete, false);
  assert.deepEqual(plan.pending, skeleton.items.slice(4).map(item => item.row));
  assert.equal(plan.snapshot, null);
  assert.deepEqual([plan.counts.kept, plan.counts.remapped, plan.counts.retired], [1, 2, 1]);
});

test('完整迁移保留目标原有绑定，只改动明确处理的冲突与换键项', () => {
  const plan = planMigration(studio(), portable(), { decisions: decisions() });
  assert.equal(plan.complete, true);
  assert.equal(plan.changed, true);
  assert.deepEqual(plan.blockers, []);
  const bindings = plan.snapshot.bindings;
  const preview = bindings.find(binding => binding.id === 'preview');
  assert.deepEqual(preview, { id: 'preview', action: 'page-preview', scope: 'layout', sequence: ['F5'] });
  const open = plan.decisions.find(decision => decision.row === 'open');
  assert.deepEqual(open.sequence, []);
  assert.equal(bindings.some(binding => binding.id === 'notes'), true);
  assert.deepEqual(bindings.find(binding => binding.id === 'open'),
    { id: 'open', action: 'open-draft', scope: 'write', sequence: ['Control+KeyO'] });
  assert.deepEqual(plan.decisions.map(decision => [decision.row, decision.decision]), [
    ['open', 'retire'], ['save', 'keep'], ['notes', 'remap'], ['heading', 'remap'],
    ['layout', 'remap'], ['grid', 'remap'], ['alignment', 'retire'], ['next', 'keep'],
    ['previous', 'keep'], ['speaker', 'remap'], ['stop', 'keep'],
  ]);
  assert.deepEqual(plan.counts, {
    source: 11, applicable: 8, reused: 4, needDecision: 3, pending: 0, kept: 4, remapped: 5, retired: 2,
  });
});

test('没有明确替换时，冲突不会覆盖目标的已有绑定', () => {
  const withoutReplace = decisions().map(decision => decision.row === 'open'
    ? { ...decision, decision: 'keep' }
    : decision);
  const plan = planMigration(studio(), portable(), { decisions: withoutReplace });
  assert.equal(plan.snapshot, null);
  assert.deepEqual(plan.blockers.map(item => item.code), ['migration-conflict']);
  assert.deepEqual(plan.blockers[0].rows, ['open', 'open']);
  const replaced = decisions().map(decision => decision.row === 'open'
    ? { ...decision, decision: 'keep', conflict: 'replace', expect: [{
        id: 'open', action: 'open-draft', scope: 'write', sequence: ['Control+KeyO'],
      }] }
    : decision);
  const published = planMigration(studio(), portable(), { decisions: replaced });
  assert.equal(published.snapshot.bindings.find(binding => binding.id === 'open').scope, 'all');
  assert.deepEqual(published.decisions.find(decision => decision.row === 'open').replaced, ['open']);
});

test('换键或沿用不可用的组合会退回确认，不猜测替代键', () => {
  const bad = decisions().map(decision => decision.row === 'speaker'
    ? { ...decision, decision: 'remap', sequence: ['F8'] }
    : decision);
  const plan = planMigration(studio(), portable(), { decisions: bad });
  assert.deepEqual(plan.rejected.map(item => item.code), ['unavailable']);
  assert.deepEqual(plan.rejected[0].problems.map(item => item.stroke), ['F8']);
  assert.equal(plan.items.find(item => item.row === 'speaker').applied, false);
  assert.equal(plan.snapshot, null);
});

test('来源发布新版后，已核对的旧版决定只在动作与组合仍对应时沿用', () => {
  const newer = structuredClone(initialProfiles[0]);
  newer.profile.bindings.find(binding => binding.id === 'grid').sequence = ['Control+KeyK', 'KeyN'];
  const stamp = { id: 'studio', version: 1, published: '2026-12-08T08:00:00.000Z' };
  const carried = decisions(1, stamp);
  const plan = planMigration(version(newer, 2, '2026-12-09T00:00:00.000Z'), portable(),
    { decisions: carried });
  assert.equal(plan.items.find(item => item.row === 'save').carried, 1);
  assert.equal(plan.items.find(item => item.row === 'grid').carried, 1);
  const unavailable = carried.map(decision => decision.row === 'notes'
    ? { ...decision, sequence: ['NumpadAdd'] }
    : decision);
  const stale = planMigration(version(newer, 2, '2026-12-09T00:00:00.000Z'), portable(),
    { decisions: unavailable });
  assert.deepEqual(stale.rejected.map(item => [item.code, item.rows]), [['source-moved', ['notes']]]);
  assert.deepEqual(stale.pending, ['notes']);
});

test('目标档案已有他人发布时，之前核对的替换不能覆盖新变动', () => {
  const expect = [{ id: 'open', action: 'open-draft', scope: 'write', sequence: ['Control+KeyO'] }];
  const replaced = decisions().map(decision => decision.row === 'open'
    ? { ...decision, decision: 'keep', conflict: 'replace', expect }
    : decision);
  const moved = structuredClone(portable());
  moved.version.snapshot.bindings.find(binding => binding.id === 'open').sequence = ['Control+Shift+KeyO'];
  const plan = planMigration(studio(), moved, { decisions: replaced, fromPublication: true });
  assert.deepEqual(plan.blockers.map(item => [item.code, item.rows]),
    [['target-changed', ['open', 'open']]]);
  assert.equal(plan.snapshot, null);
});

test('迁移决定必须标注来源动作，重复或缺失决定给出原因', () => {
  const plan = planMigration(studio(), portable(), {
    decisions: [
      { row: 'save', decision: 'keep' },
      { row: 'save', decision: 'keep' },
      { row: 'missing-row', decision: 'keep' },
      { row: 'next', decision: 'delete' },
    ],
  });
  assert.deepEqual(plan.rejected.map(item => [item.code, item.rows]), [
    ['unknown-row', ['missing-row']],
    ['action', ['save']],
  ]);
  assert.deepEqual(plan.blockers.map(item => item.code), ['decision-duplicate', 'decision']);
  assert.deepEqual(plan.pending, ['open', 'save', 'notes', 'heading', 'layout', 'grid',
    'alignment', 'next', 'previous', 'speaker', 'stop']);
});

test('目标档案自己的绑定和等待时间原样保留，候选仍是有效档案', () => {
  const target = portable();
  target.version.snapshot.bindings.push({
    id: 'review', action: 'align-items', scope: 'layout', sequence: ['Control+Shift+KeyR'],
  });
  const plan = planMigration(studio(), target, { decisions: decisions() });
  assert.equal(plan.complete, true);
  assert.deepEqual(plan.blockers, []);
  assert.equal(plan.snapshot.gap, 450);
  assert.deepEqual(plan.snapshot.bindings.find(binding => binding.id === 'review'), {
    id: 'review', action: 'align-items', scope: 'layout', sequence: ['Control+Shift+KeyR'],
  });
  assert.deepEqual(plan.warnings.map(item => item.rows),
    [['notes', 'heading'], ['layout', 'grid']]);
});
