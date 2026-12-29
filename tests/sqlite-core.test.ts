import { describe, expect, it, beforeAll, afterAll } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { join, sep } from 'node:path'
import { tmpdir } from 'node:os'
import {
  isReadonlySql,
  listDatabases,
  listTables,
  queryRows,
  resolveDbPath,
  tableSchema,
  tableSummary,
} from '../src/sqlite-core.ts'

let tempDir: string
let dir: string
let outsideDir: string
let dbPath: string

beforeAll(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'dsh-sqlite-test-'))
  dir = join(tempDir, 'workspace')
  outsideDir = join(tempDir, 'outside')
  mkdirSync(dir)
  mkdirSync(outsideDir)
  dbPath = join(dir, 'sample.db')
  const db = new DatabaseSync(dbPath)
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, age INTEGER);
    INSERT INTO users (name, age) VALUES ('Alice', 30), ('Bob', 25), ('Carol', 35);
    CREATE VIEW adult_users AS SELECT name FROM users WHERE age >= 30;
  `)
  db.close()
})

afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true })
})

describe('isReadonlySql', () => {
  it('allows read-only statements', () => {
    expect(isReadonlySql('SELECT * FROM t')).toBe(true)
    expect(isReadonlySql('with x as (select 1) select * from x')).toBe(true)
    expect(isReadonlySql('PRAGMA table_info(t)')).toBe(true)
    expect(isReadonlySql('  EXPLAIN QUERY PLAN SELECT 1')).toBe(true)
  })
  it('rejects writes', () => {
    expect(isReadonlySql('INSERT INTO t VALUES (1)')).toBe(false)
    expect(isReadonlySql('UPDATE t SET a=1')).toBe(false)
    expect(isReadonlySql('DELETE FROM t')).toBe(false)
    expect(isReadonlySql('CREATE TABLE x (a)')).toBe(false)
    expect(isReadonlySql('DROP TABLE t')).toBe(false)
  })
})

describe('resolveDbPath', () => {
  it('resolves relative paths inside workspace', () => {
    expect(resolveDbPath(dir, 'sample.db')).toBe(dbPath)
    expect(resolveDbPath(dir, join('sub', 'x.db'))).toBe(join(dir, 'sub', 'x.db'))
  })
  it('rejects paths escaping the workspace', () => {
    expect(() => resolveDbPath(dir, '..' + sep + 'evil.db')).toThrow()
    expect(() => resolveDbPath(dir, join('..', 'evil.db'))).toThrow()
    expect(() => resolveDbPath(dir, dbPath + sep + '..' + sep + '..' + sep + 'evil.db')).toThrow()
  })
  it.skipIf(process.platform !== 'win32')(
    'rejects an absolute path returned by path.relative on another drive',
    () => {
      const currentDrive = dir.slice(0, 1).toUpperCase()
      const otherDrive = currentDrive === 'Z' ? 'Y' : 'Z'
      expect(() => resolveDbPath(dir, `${otherDrive}:\\outside.db`)).toThrow(/超出工作区/)
    },
  )
  it('rejects a symlink or junction that escapes the workspace', (context) => {
    const linkName = process.platform === 'win32' ? 'escape-junction' : 'escape-link'
    const linkPath = join(dir, linkName)
    try {
      symlinkSync(outsideDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? String(error.code) : ''
      if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(code)) {
        context.skip(`symlink/junction creation unavailable: ${code}`)
      }
      throw error
    }
    expect(() => resolveDbPath(dir, join(linkName, 'evil.db'))).toThrow(/超出工作区/)
    expect(() => listDatabases(dir, linkName)).toThrow(/超出工作区/)
  })
})

describe('listDatabases', () => {
  it('finds .db files in the workspace', () => {
    const found = listDatabases(dir)
    expect(found).toContain(dbPath)
  })
})

describe('listTables', () => {
  it('lists tables and views, excluding sqlite_*', () => {
    const tables = listTables(dbPath)
    expect(tables).toContain('users')
    expect(tables).toContain('adult_users')
    expect(tables.some((t) => t.startsWith('sqlite_'))).toBe(false)
  })
})

describe('tableSchema', () => {
  it('returns column info', () => {
    const cols = tableSchema(dbPath, 'users')
    const id = cols.find((c) => c.name === 'id')!
    expect(id.pk).toBe(1)
    const name = cols.find((c) => c.name === 'name')!
    expect(name.notnull).toBe(1)
  })
  it('errors on missing table', () => {
    expect(() => tableSchema(dbPath, 'nope')).toThrow(/表不存在/)
  })
})

describe('tableSummary', () => {
  it('returns row count and per-column stats', () => {
    const s = tableSummary(dbPath, 'users')
    expect(s.rowCount).toBe(3)
    const age = s.columns.find((c) => c.name === 'age')!
    expect(age.min).toBe(25)
    expect(age.max).toBe(35)
    expect(age.avg).toBe(30)
    expect(age.distinct).toBe(3)
    const name = s.columns.find((c) => c.name === 'name')!
    expect(name.distinct).toBe(3)
    expect(name.nonNull).toBe(3)
  })
  it('handles empty-ish tables gracefully', () => {
    const db2 = new DatabaseSync(join(dir, 'empty.db'))
    db2.exec('CREATE TABLE t (x INTEGER)')
    db2.close()
    const s = tableSummary(join(dir, 'empty.db'), 't')
    expect(s.rowCount).toBe(0)
    expect(s.columns[0]!.min).toBeNull()
  })
})

describe('queryRows', () => {
  it('runs SELECT with params and respects limit', () => {
    const r = queryRows(dbPath, 'SELECT name, age FROM users WHERE age >= ?', [30], 10)
    expect(r.columns).toEqual(['name', 'age'])
    expect(r.rows.length).toBe(2)
    expect(r.truncated).toBe(false)
  })
  it('truncates over-limit results', () => {
    const r = queryRows(dbPath, 'SELECT * FROM users', [], 2)
    expect(r.rows.length).toBe(2)
    expect(r.truncated).toBe(true)
  })
  it('stops a recursive cross join at cap + 1 rows', () => {
    const r = queryRows(
      dbPath,
      `
        WITH RECURSIVE n(x) AS (
          VALUES (1)
          UNION ALL
          SELECT x + 1 FROM n
        )
        SELECT CASE
          WHEN (a.x - 1) * 2 + b.column1 > 4 THEN json('not json')
          ELSE a.x
        END AS x
        FROM n AS a
        CROSS JOIN (VALUES (1), (2)) AS b
      `,
      [],
      3,
    )
    expect(r.rows).toHaveLength(3)
    expect(r.truncated).toBe(true)
  })
  it('terminates a query that exceeds its timeout', () => {
    const started = performance.now()
    expect(() =>
      queryRows(
        dbPath,
        `
          WITH RECURSIVE cnt(x) AS (
            VALUES (1)
            UNION ALL
            SELECT x + 1 FROM cnt WHERE x < 20000000
          )
          SELECT SUM(x) FROM cnt
        `,
        [],
        10,
        150,
      ),
    ).toThrow(/查询超时/)
    expect(performance.now() - started).toBeLessThan(2000)
  })
  it('propagates SQLite errors from the query worker', () => {
    expect(() => queryRows(dbPath, 'SELECT * FROM missing_table')).toThrow(/no such table: missing_table/)
  })
  it('rejects non-readonly SQL', () => {
    expect(() => queryRows(dbPath, 'DROP TABLE users')).toThrow(/只允许只读语句|仅允许只读语句/)
  })
})
