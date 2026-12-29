/**
 * dsh-tool-sqlite 核心逻辑（纯函数、可单测）。
 *
 * 安全边界：
 * - 只读：始终以 `readOnly: true` 打开数据库，任何写语句（INSERT/UPDATE/DELETE/
 *   CREATE/DROP/ATTACH 等）都会被 SQLite 拒绝；
 * - 单语句：只用 `prepare`（一次只编译第一条语句），不走多语句 `exec`；
 * - 语句白名单：只放行 SELECT / WITH / PRAGMA / EXPLAIN / VALUES 类只读语句，
 *   防止 SELECT INTO 等边角写路径；
 * - 行数上限：查询结果默认 100 行、硬上限 500 行，防止输出膨胀；
 * - 路径边界：所有数据库路径解析后必须位于工作区内。
 */

import { spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { readdirSync, realpathSync, statSync } from 'node:fs'
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path'
import { fileURLToPath } from 'node:url'
import { deserialize, serialize } from 'node:v8'

export const MAX_ROWS = 500
export const DEFAULT_ROWS = 100
export const QUERY_TIMEOUT_MS = 5000

const QUERY_WORKER_PATH = fileURLToPath(
  new URL(`./sqlite-query-worker${extname(fileURLToPath(import.meta.url))}`, import.meta.url),
)
const QUERY_WORKER_ARGS =
  extname(QUERY_WORKER_PATH) === '.ts'
    ? ['--experimental-strip-types', QUERY_WORKER_PATH]
    : [QUERY_WORKER_PATH]
const QUERY_WORKER_MAX_BUFFER = 64 * 1024 * 1024

export interface SqliteListArgs {
  dir?: string
}

export interface SqliteTablesArgs {
  db: string
}

export interface SqliteSchemaArgs {
  db: string
  table: string
}

export interface SqliteQueryArgs {
  db: string
  sql: string
  params?: unknown[]
  limit?: number
}

export interface ColumnInfo {
  name: string
  type: string
  notnull: number
  default: unknown
  pk: number
}

/** 语句白名单：只允许以这些只读关键字开头的单条语句。 */
const READONLY_PREFIXES = ['SELECT', 'WITH', 'PRAGMA', 'EXPLAIN', 'VALUES']

export function isReadonlySql(sql: string): boolean {
  const head = sql.trimStart().toUpperCase()
  return READONLY_PREFIXES.some((p) => head === p || head.startsWith(p + ' '))
}

function isPathWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return (
    rel === '' ||
    (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))
  )
}

/** 通过 realpath 解析最深的已存在祖先，再拼回尚不存在的尾部。 */
function resolveThroughExistingAncestor(target: string): string {
  const missing: string[] = []
  let candidate = target
  while (true) {
    try {
      return resolve(realpathSync.native(candidate), ...missing)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw error
      }
      const parent = dirname(candidate)
      if (parent === candidate) {
        return target
      }
      missing.unshift(basename(candidate))
      candidate = parent
    }
  }
}

function resolvePathWithinWorkspace(workspace: string, input: string, label: string): string {
  const lexicalRoot = resolve(workspace)
  const abs = resolve(lexicalRoot, input)
  if (!isPathWithin(lexicalRoot, abs)) {
    throw new Error(`sqlite: ${label}超出工作区: ${input}`)
  }
  const realRoot = resolveThroughExistingAncestor(lexicalRoot)
  const realAbs = resolveThroughExistingAncestor(abs)
  if (!isPathWithin(realRoot, realAbs)) {
    throw new Error(`sqlite: ${label}超出工作区: ${input}`)
  }
  return abs
}

/** 确保路径位于工作区目录内；非法路径直接抛错。 */
export function resolveDbPath(workspace: string, db: string): string {
  if (!db || typeof db !== 'string') {
    throw new Error('sqlite: db 参数不能为空')
  }
  return resolvePathWithinWorkspace(workspace, db, '数据库路径')
}

/** 扫描工作区（一层递归）内所有 sqlite 数据库文件。 */
export function listDatabases(workspace: string, dir?: string): string[] {
  const abs = resolvePathWithinWorkspace(workspace, dir ?? '.', '目录')
  const exts = new Set(['.db', '.sqlite', '.sqlite3', '.db3'])
  const found: string[] = []
  const scan = (d: string, depth: number) => {
    if (depth > 2) return
    let entries: import('node:fs').Dirent[]
    try {
      entries = readdirSync(d, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const full = join(d, e.name)
      if (e.isDirectory()) {
        if (e.name === 'node_modules' || e.name.startsWith('.')) continue
        scan(full, depth + 1)
      } else if (e.isFile() && exts.has(extname(e.name).toLowerCase())) {
        found.push(full)
      }
    }
  }
  scan(abs, 0)
  return found.sort()
}

function assertDbExists(absPath: string): void {
  try {
    statSync(absPath)
  } catch {
    throw new Error(`sqlite: 数据库文件不存在: ${absPath}`)
  }
}

function openDb(absPath: string): DatabaseSync {
  assertDbExists(absPath)
  // readOnly: true —— 写语句在此被 SQLite 拒绝（“attempt to write a readonly database”）。
  return new DatabaseSync(absPath, { readOnly: true })
}

/** 列出库内所有表（含视图）。 */
export function listTables(absPath: string): string[] {
  const db = openDb(absPath)
  try {
    const rows = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as { name: string }[]
    return rows.map((r) => r.name)
  } finally {
    db.close()
  }
}

/** 列出单表结构。 */
export function tableSchema(absPath: string, table: string): ColumnInfo[] {
  const db = openDb(absPath)
  try {
    const rows = db
      .prepare(`PRAGMA table_info(${quoteIdent(table)})`)
      .all() as unknown as ColumnInfo[]
    if (rows.length === 0) {
      // 表不存在时 PRAGMA 返回空；给出明确错误
      const exists = listTables(absPath)
      throw new Error(`sqlite: 表不存在: ${table}；现有表: ${exists.join(', ') || '(无)'}`)
    }
    return rows
  } finally {
    db.close()
  }
}

/** 执行只读查询，返回 JSON 行数组。 */
export function queryRows(
  absPath: string,
  sql: string,
  params: unknown[] = [],
  limit = DEFAULT_ROWS,
  timeoutMs = QUERY_TIMEOUT_MS,
): { columns: string[]; rows: unknown[][]; truncated: boolean } {
  if (!isReadonlySql(sql)) {
    throw new Error(
      'sqlite: 仅允许只读语句（SELECT / WITH / PRAGMA / EXPLAIN / VALUES）；写入请使用其他工具',
    )
  }
  const cap = Math.max(1, Math.min(limit, MAX_ROWS))
  assertDbExists(absPath)
  const effectiveTimeout = Math.max(1, Math.floor(timeoutMs))
  const result = spawnSync(process.execPath, QUERY_WORKER_ARGS, {
    input: serialize({ absPath, sql, params, cap }),
    timeout: effectiveTimeout,
    killSignal: 'SIGKILL',
    maxBuffer: QUERY_WORKER_MAX_BUFFER,
  })
  const timeoutError = result.error as NodeJS.ErrnoException | undefined
  if (timeoutError?.code === 'ETIMEDOUT') {
    throw new Error(`sqlite: 查询超时（${effectiveTimeout}ms）`)
  }
  if (result.error) {
    throw result.error
  }
  if (!result.stdout || result.stdout.length === 0) {
    const detail = result.stderr?.toString('utf8').trim()
    throw new Error(`sqlite: 查询进程异常退出${detail ? `: ${detail}` : ''}`)
  }
  const response = deserialize(result.stdout) as
    | { ok: true; value: { columns: string[]; rows: unknown[][]; truncated: boolean } }
    | { ok: false; error: { name: string; message: string; stack?: string } }
  if (!response.ok) {
    const error = new Error(response.error.message)
    error.name = response.error.name
    if (response.error.stack) error.stack = response.error.stack
    throw error
  }
  return response.value
}

/** 标识符加引号，防止注入（仅用于表名/列名包装）。 */
function quoteIdent(name: string): string {
  return '"' + String(name).replaceAll('"', '""') + '"'
}

export interface ColumnSummary {
  name: string
  type: string
  nonNull: number
  distinct: number
  min: string | number | null
  max: string | number | null
  avg: number | null
}

export interface TableSummary {
  rowCount: number
  columns: ColumnSummary[]
}

/** 单表列统计摘要（省 token：模型不用 SELECT 全表就知道数据分布）。 */
export function tableSummary(absPath: string, table: string): TableSummary {
  const db = openDb(absPath)
  try {
    const t = quoteIdent(table)
    const count = (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n
    const cols = tableSchema(absPath, table)
    const columns = cols.map((c) => {
      const q = quoteIdent(c.name)
      // 数值列做 min/max/avg；所有列做 distinct 与空值计数（抽样 10000 行内）
      const isNumeric = ['INTEGER', 'REAL', 'NUMERIC', 'FLOAT', 'DOUBLE', 'DECIMAL'].includes(
        (c.type || '').toUpperCase(),
      )
      const row = db
        .prepare(
          `SELECT COUNT(${q}) AS nonNull, COUNT(DISTINCT ${q}) AS cntDistinct ` +
            `${isNumeric ? `, MIN(${q}) AS mn, MAX(${q}) AS mx, AVG(${q}) AS av` : ''} ` +
            `FROM (SELECT * FROM ${t} LIMIT 10000)`,
        )
        .get() as { nonNull: number; cntDistinct: number; mn?: number | null; mx?: number | null; av?: number | null }
      return {
        name: c.name,
        type: c.type || '?',
        nonNull: row.nonNull,
        distinct: row.cntDistinct,
        min: isNumeric ? (row.mn ?? null) : null,
        max: isNumeric ? (row.mx ?? null) : null,
        avg: isNumeric && row.av !== undefined ? Math.round((row.av ?? 0) * 100) / 100 : null,
      } satisfies ColumnSummary
    })
    return { rowCount: count, columns }
  } finally {
    db.close()
  }
}
