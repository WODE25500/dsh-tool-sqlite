import { readFileSync, writeSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { deserialize, serialize } from 'node:v8'

interface QueryWorkerInput {
  absPath: string
  sql: string
  params: unknown[]
  cap: number
}

interface QueryWorkerResult {
  columns: string[]
  rows: unknown[][]
  truncated: boolean
}

type QueryWorkerResponse =
  | { ok: true; value: QueryWorkerResult }
  | { ok: false; error: { name: string; message: string; stack?: string } }

function send(response: QueryWorkerResponse): void {
  writeSync(process.stdout.fd, serialize(response))
}

const input = deserialize(readFileSync(0)) as QueryWorkerInput
let db: DatabaseSync | undefined
let response: QueryWorkerResponse

try {
  db = new DatabaseSync(input.absPath, { readOnly: true })
  const stmt = db.prepare(input.sql)
  const columns = stmt.columns().map((column) => column.name)
  const rows: unknown[][] = []
  let truncated = false
  for (const row of stmt.iterate(...(input.params as never[]))) {
    if (rows.length === input.cap) {
      truncated = true
      break
    }
    rows.push(columns.map((column) => row[column] ?? null))
  }
  response = { ok: true, value: { columns, rows, truncated } }
} catch (error) {
  const normalized = error instanceof Error ? error : new Error(String(error))
  response = {
    ok: false,
    error: {
      name: normalized.name,
      message: normalized.message,
      stack: normalized.stack,
    },
  }
} finally {
  db?.close()
}

send(response)
