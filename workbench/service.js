import { changesMatter, describeChanges, inspectDraft, MappingError } from '../mapping/bindings.js';
import { planMigration } from '../mapping/migration.js';
import { runTrial } from '../mapping/trial.js';
import { getCatalog } from '../mapping/devices.js';
import { sampleTrials } from './fixtures.js';
import { WorkbenchError } from './ledger.js';

function readBase(value) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new WorkbenchError(400, 'base', '请选择正整数版本作为编辑基线');
  }
  return value;
}

function readNote(value) {
  const note = typeof value === 'string' ? value.trim() : '';
  if (!note || note.length > 200) {
    throw new WorkbenchError(400, 'note', '发布说明需包含 1 到 200 个字符');
  }
  return note;
}

function readSource(request) {
  const value = request?.from ?? (request?.source === undefined
    ? undefined
    : { id: request.source, version: request.sourceVersion });
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new WorkbenchError(400, 'migration-source', '请选择迁移来源档案与正式版本');
  }
  const id = value.id;
  const version = value.version ?? value.number;
  if (typeof id !== 'string' || !/^[a-z][a-z0-9-]*$/.test(id)) {
    throw new WorkbenchError(400, 'migration-source', '来源档案标识无效');
  }
  return { id, version: readBase(version) };
}

function readDecisions(value) {
  if (value === undefined) return undefined;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return Object.entries(value).map(([row, record]) =>
      record && typeof record === 'object' && !Array.isArray(record) ? { row, ...record } : record);
  }
  if (!Array.isArray(value)) throw new WorkbenchError(400, 'migration-decisions', '迁移决定需按来源动作逐项提供');
  return value;
}

function sourceRecord(record) {
  return {
    id: record.id,
    label: record.label,
    version: record.version.number,
    published: record.version.timestamp,
  };
}

export class Studio {
  constructor(ledger, clock = () => new Date()) {
    this.ledger = ledger;
    this.clock = clock;
  }

  home() {
    return this.ledger.list();
  }

  catalog() {
    return { ...getCatalog(), trials: structuredClone(sampleTrials) };
  }

  read(id, version) {
    return this.ledger.get(id, version);
  }

  history(id) {
    return this.ledger.history(id);
  }

  preview(id, request) {
    const base = readBase(request?.base);
    const original = this.ledger.get(id, base);
    const head = this.ledger.get(id).version.number;
    const audit = inspectDraft(request.draft);
    const changes = audit.blockers.length ? null : describeChanges(original.version.snapshot, audit.profile);
    return {
      base,
      head,
      stale: head !== base,
      changed: changes === null ? false : changesMatter(changes),
      compatible: audit.blockers.length === 0,
      changes,
      blockers: audit.blockers,
      warnings: audit.warnings,
    };
  }

  #migrationRequest(id, request) {
    const base = request?.base === undefined ? undefined : readBase(request.base);
    const target = this.ledger.get(id, base);
    const head = this.ledger.get(id).version.number;
    const origin = readSource(request);
    if (origin.id === id) {
      throw new WorkbenchError(400, 'migration-source', '迁移来源不能是目标档案本身');
    }
    const source = this.ledger.get(origin.id, origin.version);
    const decisions = readDecisions(request.decisions);
    const plan = planMigration(source, target, {
      decisions,
      fromPublication: Boolean(request?.forPublication),
    });
    return {
      target: id,
      base: target.version.number,
      head,
      stale: head !== target.version.number,
      source: sourceRecord({ id: origin.id, label: source.label, version: source.version }),
      from: { id: origin.id, version: origin.version },
      ...plan,
    };
  }

  migration(id, request) {
    return this.#migrationRequest(id, request);
  }

  migrationTrial(id, request) {
    const plan = this.#migrationRequest(id, { ...request, forPublication: false });
    if (!plan.snapshot) {
      throw new WorkbenchError(422, 'migration-blocking', '候选尚未通过核对，无法试按',
        plan.blockers.length ? plan.blockers : plan.pending.map(row => ({
          code: 'decision', message: '需要确认这一来源动作的处理方式', rows: [row],
        })));
    }
    try {
      return {
        id,
        version: plan.base,
        source: 'migration',
        sourceVersion: plan.source.version,
        ...runTrial(plan.snapshot, request),
      };
    } catch (error) {
      if (error instanceof MappingError) throw new WorkbenchError(422, error.code, error.message);
      throw error;
    }
  }

  async migrationPublish(id, request) {
    const note = readNote(request?.note);
    const plan = this.#migrationRequest(id, { ...request, forPublication: true });
    if (plan.stale) {
      throw new WorkbenchError(409, 'head-moved', '正式版本已移动，请核对编辑基线', {
        head: plan.head,
        expected: plan.base,
      });
    }
    if (plan.blockers.length) {
      throw new WorkbenchError(422, 'migration-blocking', '请先处理迁移的阻塞问题', plan.blockers);
    }
    const unresolved = plan.items.filter(item => !item.applied);
    if (unresolved.length) {
      throw new WorkbenchError(422, 'migration-pending', '来源动作尚未全部核对，不能发布', unresolved.map(item => ({
        code: 'decision',
        message: '需要确认这一来源动作是沿用、换键还是结束使用',
        rows: [item.row],
      })));
    }
    if (!plan.snapshot || !plan.changed) {
      throw new WorkbenchError(409, 'no-change', '迁移没有形成正式配置的变化');
    }
    const migration = {
      schema: 1,
      source: plan.source,
      decisions: plan.decisions.map(decision => ({
        row: decision.row,
        action: decision.action,
        scope: decision.scope,
        decision: decision.decision,
        targetId: decision.targetId,
        sourceSequence: (plan.items.find(item => item.row === decision.row)?.sequence ?? []).slice(),
        sequence: decision.sequence.slice(),
        replaced: decision.replaced.slice(),
        ...(decision.expect ? { expect: structuredClone(decision.expect) } : {}),
      })),
    };
    const published = await this.ledger.publish(id, plan.base, plan.snapshot, note, this.clock, migration);
    return { ...published, source: plan.source, migration: structuredClone(migration) };
  }

  async publish(id, request) {
    const note = readNote(request?.note);
    const result = this.preview(id, request);
    if (result.stale) {
      throw new WorkbenchError(409, 'head-moved', '正式版本已移动，请核对编辑基线', {
        head: result.head,
        expected: result.base,
      });
    }
    if (!result.compatible) {
      throw new WorkbenchError(422, 'blocking', '请先处理阻塞问题', result.blockers);
    }
    if (!result.changed) throw new WorkbenchError(409, 'no-change', '正式配置没有变化');
    const { profile } = inspectDraft(request.draft);
    return this.ledger.publish(id, result.base, profile, note, this.clock);
  }

  trial(id, request) {
    const selected = this.ledger.get(id, request?.version === undefined ? undefined : readBase(request.version));
    let profile = selected.version.snapshot;
    if (request?.draft !== undefined) {
      if (request.version === undefined) {
        throw new WorkbenchError(400, 'trial-base', '试按编辑稿时请选择基线版本');
      }
      const audit = inspectDraft(request.draft);
      if (audit.blockers.length) {
        throw new WorkbenchError(422, 'blocking', '档案有阻塞问题，无法试按', audit.blockers);
      }
      profile = audit.profile;
    }
    try {
      return {
        id,
        version: selected.version.number,
        source: request?.draft === undefined ? 'published' : 'draft',
        ...runTrial(profile, request),
      };
    } catch (error) {
      if (error instanceof MappingError) throw new WorkbenchError(422, error.code, error.message);
      throw error;
    }
  }

  export(id, number) {
    const record = this.ledger.get(id, number);
    const { version } = record;
    return {
      schema: 1,
      id,
      version: version.number,
      parent: version.parent,
      label: record.label,
      published: version.timestamp,
      ...(version.migration ? { migration: structuredClone(version.migration) } : {}),
      ...version.snapshot,
    };
  }
}
