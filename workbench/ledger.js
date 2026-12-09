import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { actionId, hasAction, hasScope } from '../mapping/devices.js';
import { inspectDraft } from '../mapping/bindings.js';
import { MIGRATION_DECISIONS } from '../mapping/migration.js';
import { initialProfiles } from './fixtures.js';

export class WorkbenchError extends Error {
  constructor(status, code, message, details = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const unknownProfile = () => new WorkbenchError(404, 'profile', '档案不存在');
const unknownVersion = () => new WorkbenchError(404, 'version', '正式版本不存在');
const copy = value => structuredClone(value);
const profileId = /^[a-z][a-z0-9-]*$/;
const rowId = value => typeof value === 'string' && actionId.test(value) && value.length <= 48;
const strokeList = value => Array.isArray(value) && value.length <= 3 &&
  value.every(stroke => typeof stroke === 'string' && stroke.length <= 80);

function seed() {
  return {
    schema: 1,
    profiles: initialProfiles.map(record => ({
      id: record.id,
      label: record.label,
      versions: [{
        number: 1,
        parent: null,
        timestamp: '2026-12-08T08:00:00.000Z',
        note: '初始档案',
        snapshot: copy(record.profile),
      }],
    })),
  };
}

function validMigration(value) {
  if (value === undefined || value === null) return true;
  if (typeof value !== 'object' || Array.isArray(value) || value.schema !== 1) return false;
  const source = value.source;
  if (!source || typeof source !== 'object' || !profileId.test(source.id ?? '') ||
      !Number.isSafeInteger(source.version) || source.version < 1 ||
      typeof source.label !== 'string' || !Number.isFinite(Date.parse(source.published))) {
    return false;
  }
  if (!Array.isArray(value.decisions) || value.decisions.length > 600) return false;
  const seen = new Set();
  for (const decision of value.decisions) {
    if (!decision || typeof decision !== 'object') return false;
    if (!rowId(decision.row) || seen.has(decision.row)) return false;
    seen.add(decision.row);
    if (!hasAction(decision.action) || !hasScope(decision.scope)) return false;
    if (!MIGRATION_DECISIONS.includes(decision.decision)) return false;
    if (!rowId(decision.targetId)) return false;
    if (!strokeList(decision.sourceSequence)) return false;
    if (decision.decision === 'retire') {
      if (!strokeList(decision.sequence) || decision.sequence.length) return false;
    } else if (!strokeList(decision.sequence) || !decision.sequence.length) {
      return false;
    }
    if (!Array.isArray(decision.replaced) || !decision.replaced.every(rowId)) return false;
    if (decision.carriedFrom !== undefined &&
        (!Number.isSafeInteger(decision.carriedFrom) || decision.carriedFrom < 1)) return false;
    if (decision.expect !== undefined) {
      if (!Array.isArray(decision.expect) || !decision.expect.every(item =>
        item && rowId(item.id) && hasAction(item.action) && hasScope(item.scope) &&
        strokeList(item.sequence) && item.sequence.length)) return false;
    }
  }
  return true;
}

function same(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function checkMigration(state, targetId, snapshot, migration) {
  if (!validMigration(migration)) return false;
  if (migration.source.id === targetId) return false;
  const sourceRecord = state.profiles.find(item => item.id === migration.source.id);
  if (!sourceRecord) return false;
  const sourceVersion = sourceRecord.versions.find(item => item.number === migration.source.version);
  if (!sourceVersion || sourceVersion.timestamp !== migration.source.published) return false;
  if (migration.source.label !== sourceRecord.label) return false;
  const sourceRows = new Map(sourceVersion.snapshot.bindings.map(binding => [binding.id, binding]));
  // Every source action must be accounted for, so publishing never drops one silently.
  if (migration.decisions.length !== sourceRows.size) return false;
  const covered = new Set();
  const targetRows = new Set(snapshot.bindings.map(binding => binding.id));
  for (const decision of migration.decisions) {
    const origin = sourceRows.get(decision.row);
    if (!origin || origin.action !== decision.action || origin.scope !== decision.scope) return false;
    if (!same(origin.sequence, decision.sourceSequence)) return false;
    covered.add(decision.row);
    if (decision.decision === 'retire') continue;

    if (!targetRows.has(decision.targetId)) return false;
    const applied = snapshot.bindings.find(binding => binding.id === decision.targetId);
    if (applied.action !== decision.action || applied.scope !== decision.scope ||
        !same(applied.sequence, decision.sequence)) {
      return false;
    }
  }
  return covered.size === sourceRows.size;
}

function shape(item) {
  return JSON.stringify([item?.id, item?.action, item?.scope, item?.sequence]);
}

function currentMigration(state, targetId, migration) {
  // A replacement was reviewed against the target bindings the editor saw. If the
  // head has since changed those bindings (another publication), the reviewed
  // combination must not overwrite them silently.
  const head = state.profiles.find(item => item.id === targetId).versions.at(-1);
  const prior = new Map(head.snapshot.bindings.map(binding => [binding.id, binding]));
  for (const decision of migration.decisions) {
    if (!decision.replaced?.length) continue;
    if (!Array.isArray(decision.expect)) return false;
    const now = decision.replaced.filter(id => prior.has(id)).map(id => prior.get(id));
    const before = decision.expect.filter(item => decision.replaced.includes(item?.id));
    if (JSON.stringify(now.map(shape)) !== JSON.stringify(before.map(shape))) return false;
  }
  return true;
}

function validVersion(version, index) {
  return version?.number === index + 1 &&
    version.parent === (index === 0 ? null : index) &&
    typeof version.note === 'string' &&
    Number.isFinite(Date.parse(version.timestamp)) &&
    inspectDraft(version.snapshot).blockers.length === 0 &&
    validMigration(version.migration);
}

function validateLedger(data) {
  if (data?.schema !== 1 || !Array.isArray(data.profiles) || !data.profiles.length) {
    throw new Error('档案数据不可读取或版本不受支持');
  }
  const ids = new Set();
  const stamps = new Map();
  for (const record of data.profiles) {
    if (typeof record?.id !== 'string' || typeof record.label !== 'string' || ids.has(record.id) ||
        !Array.isArray(record.versions) || !record.versions.length || !record.versions.every(validVersion)) {
      throw new Error('档案历史不完整');
    }
    ids.add(record.id);
    stamps.set(record.id, new Set(record.versions.map(version => version.number + '#' + version.timestamp)));
  }
  for (const record of data.profiles) {
    for (const version of record.versions) {
      if (!version.migration) continue;
      const source = stamps.get(version.migration.source.id);
      if (!source || !source.has(version.migration.source.version + '#' + version.migration.source.published)) {
        throw new Error('档案迁移记录引用了未知的来源正式版本');
      }
    }
  }
}

export async function persistLedger(path, data) {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true });
  const temporary = path + '.' + randomUUID() + '.tmp';
  try {
    const handle = await open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(data) + '\n');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

export class Ledger {
  #state;
  #queue = Promise.resolve();

  constructor(state, save) {
    this.#state = state;
    this.save = save;
  }

  static async open(path, persist = persistLedger) {
    let data;
    try {
      data = JSON.parse(await readFile(path, 'utf8'));
      validateLedger(data);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      data = seed();
      await persist(path, data);
    }
    return new Ledger(data, state => persist(path, state));
  }

  #record(state, id) {
    const record = state.profiles.find(item => item.id === id);
    if (!record) throw unknownProfile();
    return record;
  }

  list() {
    return this.#state.profiles.map(({ id, label, versions }) => {
      const head = versions.at(-1);
      return { id, label, head: head.number, device: head.snapshot.device, count: head.snapshot.bindings.length };
    });
  }

  get(id, number) {
    const record = this.#record(this.#state, id);
    const version = number === undefined ? record.versions.at(-1) : record.versions.find(item => item.number === number);
    if (!version) throw unknownVersion();
    return copy({ id, label: record.label, version });
  }

  history(id) {
    return this.#record(this.#state, id).versions.slice().reverse().map(version => ({
      number: version.number,
      parent: version.parent,
      timestamp: version.timestamp,
      note: version.note,
      count: version.snapshot.bindings.length,
      device: version.snapshot.device,
      ...(version.migration
        ? { migration: {
            source: copy(version.migration.source),
            decisions: copy(version.migration.decisions),
          } }
        : {}),
    }));
  }

  publish(id, expected, snapshot, note, clock, migration = null) {
    const publication = this.#queue.then(async () => {
      const state = copy(this.#state);
      const record = this.#record(state, id);
      const head = record.versions.at(-1);
      if (head.number !== expected) {
        throw new WorkbenchError(409, 'head-moved', '正式版本已移动，请核对编辑基线', { expected, head: head.number });
      }
      const version = {
        number: head.number + 1,
        parent: head.number,
        timestamp: clock().toISOString(),
        note,
        snapshot: copy(snapshot),
        ...(migration ? { migration: copy(migration) } : {}),
      };
      if (migration && !checkMigration(state, id, version.snapshot, version.migration)) {
        throw new WorkbenchError(409, 'migration-stale', '迁移记录与来源版本或目标档案不一致，请重新核对');
      }
      if (migration && !currentMigration(state, id, migration)) {
        throw new WorkbenchError(409, 'migration-changed', '目标档案的绑定已变化，之前核对的组合不能直接覆盖');
      }
      record.versions.push(version);
      await this.save(state);
      this.#state = state;
      return copy({ id, label: record.label, version });
    });
    this.#queue = publication.catch(() => {});
    return publication;
  }
}
