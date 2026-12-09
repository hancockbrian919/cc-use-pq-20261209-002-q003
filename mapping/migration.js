import { changesMatter, describeChanges, inspectDraft, MappingError, readStroke } from './bindings.js';
import { actionId, getDevice } from './devices.js';

export const MIGRATION_DECISIONS = ['keep', 'remap', 'retire'];

const issue = (code, message, rows = [], extra = {}) => ({ code, message, rows, ...extra });
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const sharedScope = (left, right) => left === right || left === 'all' || right === 'all';
const finding = (binding, extra = {}) => ({
  id: binding.id,
  action: binding.action,
  scope: binding.scope,
  sequence: binding.sequence.slice(),
  ...extra,
});

function usable(strokes, device) {
  const sequence = [];
  const missing = [];
  for (const stroke of Array.isArray(strokes) ? strokes : []) {
    try {
      sequence.push(readStroke(stroke, device));
    } catch (error) {
      if (!(error instanceof MappingError)) throw error;
      missing.push({ stroke, code: error.code, message: error.message });
    }
  }
  return { ok: missing.length === 0 && sequence.length > 0, sequence, missing };
}

function targetCollisions(action, scope, sequence, targetId, bindings) {
  const found = [];
  const identity = bindings.find(binding => binding.id === targetId);
  if (identity && !(identity.action === action && identity.scope === scope && same(identity.sequence, sequence))) {
    found.push(identity);
  }
  for (const binding of bindings) {
    if (binding.id === targetId) continue;
    if (sharedScope(scope, binding.scope) && same(binding.sequence, sequence)) found.push(binding);
  }
  return found;
}

function classify(binding, bindings, device) {
  const identity = bindings.find(item => item.id === binding.id) ?? null;
  const check = usable(binding.sequence, device);
  if (!check.ok) return { status: 'unavailable', check, identity, conflicts: [] };
  if (identity) {
    const exact = identity.action === binding.action && identity.scope === binding.scope &&
      same(identity.sequence, check.sequence);
    if (exact) return { status: 'reused', check, identity, conflicts: [] };
    return { status: 'conflict', check, identity, conflicts: [identity] };
  }
  const collisions = targetCollisions(binding.action, binding.scope, check.sequence, binding.id, bindings);
  if (collisions.length) return { status: 'conflict', check, identity, conflicts: collisions };
  return { status: 'applicable', check, identity, conflicts: [] };
}

function readDecisions(input, sourceRows) {
  const records = [];
  const rejected = [];
  const blockers = [];
  const seen = new Set();
  if (input !== undefined && !Array.isArray(input)) {
    blockers.push(issue('decisions', '迁移决定需按来源动作逐项提供'));
    return { records, rejected, blockers };
  }
  for (const value of input ?? []) {
    const row = value?.row;
    if (typeof row !== 'string' || !sourceRows.has(row)) {
      rejected.push(issue('unknown-row', '来源正式版本中已经没有这一绑定', [String(row)]));
      continue;
    }
    if (seen.has(row)) {
      blockers.push(issue('decision-duplicate', '同一来源动作只能作出一项迁移决定', [row]));
      continue;
    }
    seen.add(row);
    if (!MIGRATION_DECISIONS.includes(value?.decision)) {
      blockers.push(issue('decision', '迁移决定须为沿用、换键或结束使用', [row]));
      continue;
    }
    records.push({
      row,
      action: typeof value.action === 'string' ? value.action : undefined,
      decision: value.decision,
      sequence: value.sequence,
      targetId: value.targetId,
      conflict: value.conflict,
      expect: value.expect,
      base: value.base,
      source: value.source,
    });
  }
  return { records, rejected, blockers };
}

function reviewed(expect, conflicts) {
  if (!Array.isArray(expect)) return false;
  const current = conflicts.map(binding => finding(binding));
  if (expect.length !== current.length) return false;
  return expect.every(item => current.some(entry =>
    entry.id === item?.id && entry.action === item?.action && entry.scope === item?.scope &&
    same(entry.sequence, item?.sequence)));
}

/**
 * 以来源正式版本逐项核对迁移到目标档案的处理方式。
 * 未明确决定的来源动作保持待确认，绝不静默丢弃。
 */
export function planMigration(source, target, options = {}) {
  const sourceBindings = source.version.snapshot.bindings;
  const sourceStamp = {
    id: source.id ?? null,
    version: source.version.number,
    published: source.version.timestamp,
  };
  const targetDevice = getDevice(target.version.snapshot.device);
  const rows = new Map(sourceBindings.map(binding => [binding.id, binding]));
  const mode = readDecisions(options.decisions, rows);
  const blockers = [...mode.blockers];
  const rejected = [...mode.rejected];
  const warnings = [];
  const records = [];
  const items = [];
  const candidate = target.version.snapshot.bindings.map(binding => structuredClone(binding));

  if (!targetDevice) {
    blockers.push(issue('migration-device', '目标档案的物理配列不存在'));
  }

  const supplied = new Map();
  for (const record of mode.records) {
    if (supplied.has(record.row)) {
      blockers.push(issue('decision-duplicate', '同一来源动作只能作出一项迁移决定', [record.row]));
      continue;
    }
    supplied.set(record.row, record);
  }

  let applicable = 0;
  let reused = 0;
  let pending = 0;
  let kept = 0;
  let remapped = 0;
  let retired = 0;

  for (const binding of sourceBindings) {
    const view = targetDevice
      ? classify(binding, target.version.snapshot.bindings, targetDevice)
      : { status: 'unavailable', check: { ok: false, sequence: [], missing: [] }, identity: null, conflicts: [] };
    if (view.status === 'applicable' || view.status === 'reused') applicable++;
    if (view.status === 'reused') reused++;
    const item = {
      row: binding.id,
      action: binding.action,
      scope: binding.scope,
      sequence: binding.sequence.slice(),
      status: view.status,
      suggestion: view.status === 'applicable' || view.status === 'reused' ? 'keep' : null,
      missing: view.check.missing,
      conflicts: view.conflicts.map(conflict => finding(conflict)),
      target: view.identity ? finding(view.identity) : null,
    };
    const decision = supplied.get(binding.id);
    if (!decision) {
      pending++;
      items.push({ ...item, decision: null, applied: false, planned: null, targetId: binding.id, replaced: [] });
      continue;
    }
    if (decision.action === undefined) {
      rejected.push(issue('action', '迁移决定需要标注来源动作，以便确认仍对应同一动作', [binding.id]));
      pending++;
      items.push({ ...item, decision: decision.decision, applied: false, reason: 'missing-action',
        planned: null, targetId: binding.id, replaced: [] });
      continue;
    }
    if (decision.action !== binding.action) {
      rejected.push(issue('stale-action', '来源动作已变化，原有迁移决定需要重新确认', [binding.id],
        { expected: binding.action, received: decision.action }));
      pending++;
      items.push({ ...item, decision: decision.decision, applied: false, reason: 'stale-action',
        planned: null, targetId: binding.id, replaced: [] });
      continue;
    }
    if (decision.base !== undefined && decision.base !== target.version.number) {
      blockers.push(issue('migration-base', '迁移决定针对其他目标基线，需要重新核对', [binding.id]));
      pending++;
      items.push({ ...item, decision: decision.decision, applied: false, reason: 'migration-base',
        planned: null, targetId: binding.id, replaced: [] });
      continue;
    }
    if (decision.source !== undefined &&
        (decision.source.id !== sourceStamp.id || decision.source.version !== sourceStamp.version ||
         decision.source.published !== sourceStamp.published)) {
      // A decision made against an earlier publication (for example v1 of the same
      // source) may be reused for the new publication only while it still names the
      // same action and a combination that remains usable on the target.
      const sameOrigin = decision.source.id === sourceStamp.id;
      const usableCarry = sameOrigin && decision.action === binding.action &&
        (decision.decision === 'retire' ||
          (decision.decision === 'keep' && view.check.ok) ||
          (decision.decision === 'remap' && usable(decision.sequence, targetDevice).ok));
      if (!usableCarry) {
        rejected.push(issue('source-moved',
          '来源版本已更新，原有迁移决定需要重新确认', [binding.id],
          { source: decision.source, current: sourceStamp }));
        pending++;
        items.push({ ...item, decision: decision.decision, applied: false, reason: 'source-moved',
          planned: null, targetId: binding.id, replaced: [] });
        continue;
      }
      item.carried = decision.source.version;
    }
    if (decision.decision === 'retire') {
      let removed = [];
      if (decision.conflict !== undefined && decision.conflict !== 'replace') {
        blockers.push(issue('conflict-mode', '处理目标档案冲突的方式不受支持', [binding.id]));
        pending++;
        items.push({ ...item, decision: 'retire', applied: false, reason: 'conflict-mode',
          planned: null, targetId: binding.id, replaced: [] });
        continue;
      }
      if (decision.conflict === 'replace') {
        const conflicts = targetCollisions(binding.action, binding.scope, binding.sequence,
          binding.id, candidate);
        if (options.fromPublication && !reviewed(decision.expect, conflicts)) {
          blockers.push(issue('target-changed',
            '目标档案的绑定已变化，之前核对的组合不能再覆盖，需要重新核对',
            [binding.id, ...conflicts.map(entry => entry.id)]));
          pending++;
          items.push({ ...item, decision: 'retire', applied: false, reason: 'target-changed',
            planned: [], targetId: binding.id, replaced: [] });
          continue;
        }
        removed = conflicts.map(entry => entry.id);
        for (const conflicting of conflicts) {
          const index = candidate.findIndex(entry => entry.id === conflicting.id);
          if (index !== -1) candidate.splice(index, 1);
        }
      }
      const record = {
        row: binding.id,
        action: binding.action,
        scope: binding.scope,
        decision: 'retire',
        targetId: binding.id,
        sequence: [],
        replaced: removed,
        carriedFrom: item.carried,
      };
      records.push(record);
      retired++;
      items.push({ ...item, decision: 'retire', applied: true, planned: [], targetId: binding.id,
        replaced: removed, expect: [] });
      continue;
    }

    const targetId = decision.targetId ?? binding.id;
    if (typeof targetId !== 'string' || !actionId.test(targetId) || targetId.length > 48) {
      blockers.push(issue('target-id', '目标绑定标识需由短横线和小写字母或数字组成', [binding.id]));
      pending++;
      items.push({ ...item, decision: decision.decision, applied: false, reason: 'target-id',
        planned: null, targetId: binding.id, replaced: [] });
      continue;
    }
    let planned = null;
    if (decision.decision === 'keep') {
      if (!view.check.ok || view.check.sequence.length > 3) {
        rejected.push(issue('unavailable', '原组合在目标配列不可用，需要换键或结束使用', [binding.id],
          { problems: view.check.missing }));
        pending++;
        items.push({ ...item, decision: 'keep', applied: false, reason: 'unavailable',
          planned: null, targetId, replaced: [] });
        continue;
      }
      planned = view.check.sequence;
    } else {
      const remap = usable(decision.sequence, targetDevice);
      if (!remap.ok || remap.sequence.length > 3) {
        rejected.push(issue('unavailable', '换键后的组合在目标配列不可用，需要重新确认', [binding.id],
          { problems: remap.missing.length ? remap.missing : [{ code: 'sequence', message: '换键后的序列需包含一到三个组合' }] }));
        pending++;
        items.push({ ...item, decision: 'remap', applied: false, reason: 'unavailable',
          planned: null, targetId, replaced: [] });
        continue;
      }
      planned = remap.sequence;
    }

    const conflicts = targetCollisions(binding.action, binding.scope, planned, targetId, candidate);
    const record = {
      row: binding.id,
      action: binding.action,
      scope: binding.scope,
      decision: decision.decision,
      targetId,
      sequence: planned.slice(),
      replaced: [],
      carriedFrom: item.carried,
    };
    if (conflicts.length) {
      if (decision.conflict !== 'replace') {
        blockers.push(issue('migration-conflict',
          '目标档案已有绑定使用同一标识或组合，需要明确替换或调整', [binding.id, ...conflicts.map(entry => entry.id)],
          { existing: conflicts.map(entry => entry.id) }));
        items.push({ ...item, decision: decision.decision, applied: false, reason: 'conflict',
          planned, targetId, replaced: [], expect: conflicts.map(entry => finding(entry)) });
        continue;
      }
      if (options.fromPublication && !reviewed(decision.expect, conflicts)) {
        blockers.push(issue('target-changed',
          '目标档案的绑定已变化，之前核对的组合不能再覆盖，需要重新核对', [binding.id, ...conflicts.map(entry => entry.id)],
          { existing: conflicts.map(entry => entry.id) }));
        items.push({ ...item, decision: decision.decision, applied: false, reason: 'target-changed',
          planned, targetId, replaced: [], expect: conflicts.map(entry => finding(entry)) });
        continue;
      }
      record.expect = conflicts.map(entry => finding(entry));
      record.replaced = conflicts.map(entry => entry.id);
      for (const conflicting of conflicts) {
        const index = candidate.findIndex(entry => entry.id === conflicting.id);
        if (index !== -1) candidate.splice(index, 1);
      }
    }
    const keptIdentity = candidate.find(entry => entry.id === targetId);
    if (keptIdentity) {
      if (keptIdentity.action === binding.action && keptIdentity.scope === binding.scope &&
          same(keptIdentity.sequence, planned)) {
        items.push({ ...item, decision: decision.decision, applied: true, planned, targetId,
          replaced: record.replaced, expect: record.expect ?? [] });
        records.push(record);
        if (decision.decision === 'keep') kept++;
        else remapped++;
        continue;
      }
      // A binding with the chosen identifier survived replacement (for example the
      // exact source binding already in the target). Only an explicit replacement
      // may overwrite it.
      if (decision.conflict !== 'replace') {
        blockers.push(issue('migration-conflict',
          '目标档案已有绑定使用同一标识，需要明确替换或调整', [binding.id, targetId],
          { existing: [targetId] }));
        items.push({ ...item, decision: decision.decision, applied: false, reason: 'conflict',
          planned, targetId, replaced: [], expect: [finding(keptIdentity)] });
        continue;
      }
      if (options.fromPublication && !reviewed(decision.expect, [keptIdentity])) {
        blockers.push(issue('target-changed',
          '目标档案的绑定已变化，之前核对的组合不能再覆盖，需要重新核对', [binding.id, targetId]));
        items.push({ ...item, decision: decision.decision, applied: false, reason: 'target-changed',
          planned, targetId, replaced: [], expect: [finding(keptIdentity)] });
        continue;
      }
      const index = candidate.findIndex(entry => entry.id === keptIdentity.id);
      candidate.splice(index, 1);
      record.expect = (record.expect ?? []).concat(finding(keptIdentity));
      if (!record.replaced.includes(keptIdentity.id)) record.replaced.push(keptIdentity.id);
    }
    candidate.push({ id: targetId, action: binding.action, scope: binding.scope, sequence: planned });
    records.push(record);
    if (decision.decision === 'keep') kept++;
    else remapped++;
    items.push({ ...item, decision: decision.decision, applied: true, planned, targetId,
      replaced: record.replaced, expect: record.expect ?? [] });
  }

  const pendingRows = items.filter(item => !item.applied).map(item => item.row);
  let snapshot = null;
  let changed = false;
  if (blockers.length === 0) {
    const audit = inspectDraft({ ...target.version.snapshot, bindings: candidate });
    warnings.push(...audit.warnings);
    if (audit.blockers.length === 0) {
      if (pendingRows.length === 0) {
        snapshot = audit.profile;
        changed = changesMatter(describeChanges(target.version.snapshot, audit.profile));
      }
    } else {
      for (const blocker of audit.blockers) blockers.push({ ...blocker, code: 'migration-' + blocker.code });
    }
  }
  return {
    items,
    rejected,
    blockers,
    warnings,
    pending: pendingRows,
    decisions: records,
    counts: {
      source: sourceBindings.length,
      applicable,
      reused,
      needDecision: sourceBindings.length - applicable,
      pending: pendingRows.length,
      kept,
      remapped,
      retired,
    },
    changed,
    complete: pendingRows.length === 0 && blockers.length === 0 && sourceBindings.length > 0,
    snapshot,
  };
}
