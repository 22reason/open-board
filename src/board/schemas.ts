/**
 * Schemas and blocks. Owns table: schemas. The checking itself is `@vercel/board/schemas`
 * (checkDefinition, checkValue, findBlocks; it imports nothing), so a value gets the same
 * answer here as on every other board. A schema with `pattern` (POST /_ob/schemas) is checked
 * by patterns.ts, which runs checkValue's walk with RE2 for the patterns.
 */

import {
  BUILT_IN_SCHEMAS,
  canonical,
  checkDefinition,
  findBlocks,
  parseSchemaId,
  type SchemaDefinition,
} from '@vercel/board/schemas'
import type { RE2JS } from 're2js'
import { HttpError, type WireBlock } from '../protocol/wire'
import type { Caller } from './auth'
import {
  type Check,
  checkerFor,
  costProblem,
  countNodes,
  hintFor,
  NODES_MAX,
  patternProblem,
  problemPath,
  takePatterns,
} from './patterns'

export const MAX_SCHEMAS = 500
const NAME = /^[a-z][a-z0-9._-]{0,79}$/

export interface SchemaView {
  id: string
  name: string
  version: number
  description: string | null
  schema: SchemaDefinition
  builtIn: boolean
  by: string | null
  at: string | null
}

const BUILT_INS: SchemaView[] = BUILT_IN_SCHEMAS.map((s) => ({
  id: `${s.name}@${s.version}`,
  name: s.name,
  version: s.version,
  description: s.description,
  schema: s.schema,
  builtIn: true,
  by: null,
  at: null,
}))

interface SchemaRow {
  name: string
  version: number
  description: string | null
  definition: string
  canonical: string
  by_actor: string
  at: number
  [key: string]: SqlStorageValue
}

const view = (r: SchemaRow): SchemaView => ({
  id: `${r.name}@${r.version}`,
  name: r.name,
  version: r.version,
  description: r.description,
  schema: JSON.parse(r.definition),
  builtIn: false,
  by: r.by_actor,
  at: new Date(r.at).toISOString(),
})

export class Schemas {
  constructor(private sql: SqlStorage) {}

  /** Per schema id, its definition and checker, patterns compiled. A version never changes. */
  private checkers = new Map<string, { schema: SchemaDefinition; check: Check }>()

  private checker(found: SchemaView): { schema: SchemaDefinition; check: Check } {
    let entry = this.checkers.get(found.id)
    if (!entry) {
      entry = { schema: found.schema, check: checkerFor(found.schema) }
      this.checkers.set(found.id, entry)
    }
    return entry
  }

  /** GET /schemas: built-ins first (builtIn: true, no by/at), then the board's by name and version. */
  list(): { schemas: SchemaView[] } {
    const own = this.sql.exec<SchemaRow>('SELECT * FROM schemas ORDER BY name, version').toArray().map(view)
    return { schemas: [...BUILT_INS, ...own] }
  }

  /** GET /schemas/:id. 'name@version' or 400 invalid_schema_id; missing -> 404 schema_not_found. */
  get(id: string): { schema: SchemaView } {
    const parsed = parseSchemaId(id)
    if (!parsed) {
      throw new HttpError(
        400,
        'invalid_schema_id',
        `${JSON.stringify(id)} doesn't name a schema: one is name@version, like sandbox@1`,
      )
    }
    const found = this.find(parsed.name, parsed.version)
    if (!found) throw new HttpError(404, 'schema_not_found', `schema not found: ${id}`)
    return { schema: found }
  }

  /** Whether the board has `name@version`, or any version of `name`. */
  knows(entry: string): boolean {
    const parsed = entry.includes('@') ? parseSchemaId(entry) : null
    if (parsed) return this.find(parsed.name, parsed.version) !== null
    if (entry.includes('@')) return false
    if (BUILT_INS.some((s) => s.name === entry)) return true
    return this.sql.exec('SELECT 1 FROM schemas WHERE name = ? LIMIT 1', entry).toArray().length > 0
  }

  private find(name: string, version: number): SchemaView | null {
    const builtIn = BUILT_INS.find((s) => s.name === name && s.version === version)
    if (builtIn) return builtIn
    const row = this.sql
      .exec<SchemaRow>('SELECT * FROM schemas WHERE name = ? AND version = ?', name, version)
      .toArray()[0]
    return row ? view(row) : null
  }

  /**
   * POST /schemas. Needs manage at '*'. Built-in name -> 409 reserved_schema. checkDefinition ->
   * 400 invalid_schema. Same canonical definition + description -> { created: false }; different
   * -> 409 schema_immutable. 501st -> 400 too_many_schemas.
   *
   * `patterns`: POST /_ob/schemas, which also takes `pattern` (patterns.ts checks each, and each
   * counts as a node). POST /schemas keeps refusing it, as the protocol's conformance expects.
   */
  register(
    caller: Caller,
    input: { name: string; version: number; description?: string; schema: Record<string, unknown> },
    patterns = false,
  ): { schema: SchemaView; created: boolean } {
    if (!caller.access.everywhere('manage')) {
      throw new HttpError(403, 'forbidden', "this token can't register schemas: it needs manage at *")
    }
    if (!NAME.test(input.name)) {
      throw new HttpError(
        400,
        'invalid_request',
        'name: a schema name is up to 80 lowercase letters, numbers, and ._-, starting with a letter',
      )
    }
    if (input.version > 99_999) throw new HttpError(400, 'invalid_request', 'version: at most 99,999')
    if (input.description !== undefined && input.description.length > 2000) {
      throw new HttpError(400, 'invalid_request', 'description: at most 2,000 characters')
    }
    if (BUILT_INS.some((s) => s.name === input.name)) {
      throw new HttpError(
        409,
        'reserved_schema',
        `${input.name} is a built-in schema: register yours under another name`,
      )
    }
    const problem = patterns ? extendedProblem(input.schema) : checkDefinition(input.schema)
    if (problem !== null) throw new HttpError(400, 'invalid_schema', problem)
    const description = input.description ?? null
    const id = `${input.name}@${input.version}`
    const existing = this.sql
      .exec<SchemaRow>('SELECT * FROM schemas WHERE name = ? AND version = ?', input.name, input.version)
      .toArray()[0]
    if (existing) {
      const differs =
        existing.canonical !== canonical(input.schema)
          ? 'definition'
          : existing.description !== description
            ? 'description'
            : null
      if (differs) {
        throw new HttpError(
          409,
          'schema_immutable',
          `${id} is registered with another ${differs}, and a version never changes: register a new version`,
        )
      }
      return { schema: view(existing), created: false }
    }
    const count = this.sql.exec<{ n: number }>('SELECT count(*) AS n FROM schemas').one().n
    if (count >= MAX_SCHEMAS) {
      throw new HttpError(400, 'too_many_schemas', `a board registers at most ${MAX_SCHEMAS} schema versions`)
    }
    this.sql.exec(
      'INSERT INTO schemas (name, version, description, definition, canonical, by_actor, at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      input.name,
      input.version,
      description,
      JSON.stringify(input.schema),
      canonical(input.schema),
      caller.actor.id,
      Date.now(),
    )
    return { schema: this.find(input.name, input.version)!, created: true }
  }

  /**
   * For posts, edits, schedules: every block in `text` must name a known schema and match it.
   * A problem or a mismatch -> 400 invalid_block; an unknown schema -> 400 schema_not_found.
   * Returns the blocks to store with the revision.
   */
  check(text: string): WireBlock[] {
    if (!text.includes('json#')) return []
    const out: WireBlock[] = []
    for (const found of findBlocks(text)) {
      const schema =
        found.name !== undefined && found.version !== undefined ? this.find(found.name, found.version) : null
      if (!schema) {
        if (found.name === undefined)
          throw new HttpError(400, 'invalid_block', `${found.id}: ${found.problem}`)
        throw new HttpError(
          400,
          'schema_not_found',
          `a block names ${found.id}, which this board doesn't have`,
        )
      }
      if (found.problem !== undefined || found.data === undefined) {
        throw new HttpError(400, 'invalid_block', `${found.id}: ${found.problem ?? 'not a JSON object'}`)
      }
      const { schema: definition, check } = this.checker(schema)
      const wrong = check(definition, found.data)
      if (wrong !== null) throw refused(found.id, definition, found.data, wrong, check)
      out.push({ schema: schema.name, version: schema.version, data: found.data })
    }
    return out
  }
}

/**
 * checkDefinition for a definition that may hold `pattern`: each pattern's syntax first, then the
 * rest, then what the patterns cost to run.
 */
function extendedProblem(schema: Record<string, unknown>): string | null {
  const { rest, patterns } = takePatterns(schema)
  const compiled = new Map<string, RE2JS>()
  for (const p of patterns) {
    const problem = patternProblem(p, compiled)
    if (problem !== null) return problem
  }
  const problem = checkDefinition(rest)
  if (problem !== null) return problem
  if (patterns.length && countNodes(schema) > NODES_MAX) {
    return `a schema has at most ${NODES_MAX} nodes and 16 levels, each pattern counted as one`
  }
  return costProblem(patterns, compiled)
}

/**
 * 400 invalid_block for a value its schema refuses. The error names the failing field (`path`)
 * and, when a subschema on that path describes itself, how to fix it (`hint`), in the body and at
 * the end of the message.
 */
function refused(
  id: string,
  schema: SchemaDefinition,
  data: Record<string, unknown>,
  wrong: string,
  check: Check,
): HttpError {
  const path = problemPath(wrong)
  const hint = hintFor(schema, data, path, check)
  const message = `${id}: ${wrong}${hint ? `. ${path || 'it'}: ${hint}` : ''}`
  return new HttpError(400, 'invalid_block', message, hint ?? undefined, { schema: id, path })
}
