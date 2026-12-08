import { Pool } from 'pg';
import { attachDatabasePool } from '@vercel/functions';
import {
  DeleteObjectsCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { createSignedStorageUrl } from '@/lib/storage/signed-url';

type Row = Record<string, any>;

export type QueryError = {
  message: string;
  code?: string;
  detail?: string;
};

export type QueryResult<T = any> =
  | { data: T; error: null; count?: number | null }
  | { data: null; error: QueryError; count?: number | null };

const IDENTIFIER_RE = /^[a-z_][a-z0-9_]*$/;
const JSONB_COLUMNS = new Set(['data', 'matching_weights']);

const RPC_SIGNATURES: Record<string, readonly string[]> = {
  approve_payment_proof: ['proof_id', 'admin_user_id'],
};

type RelationDef = {
  parentCol: string;
  childCol: string;
  many: boolean;
  orderBy?: string;
};

const RELATIONS: Record<string, Record<string, RelationDef>> = {
  users: {
    matrimonial_profiles: { parentCol: 'id', childCol: 'user_id', many: false },
  },
  matrimonial_profiles: {
    users: { parentCol: 'user_id', childCol: 'id', many: false },
    profile_photos: { parentCol: 'id', childCol: 'profile_id', many: true, orderBy: '"order_num" ASC, "created_at" ASC' },
    education_careers: { parentCol: 'id', childCol: 'profile_id', many: false },
    lifestyles: { parentCol: 'id', childCol: 'profile_id', many: false },
    family_infos: { parentCol: 'id', childCol: 'profile_id', many: false },
    partner_preferences: { parentCol: 'id', childCol: 'profile_id', many: false },
    privacy_settings: { parentCol: 'id', childCol: 'profile_id', many: false },
  },
  conversations: {
    'users!participant_a_id': { parentCol: 'participant_a_id', childCol: 'id', many: false },
    'users!participant_b_id': { parentCol: 'participant_b_id', childCol: 'id', many: false },
    messages: { parentCol: 'id', childCol: 'conversation_id', many: true, orderBy: '"created_at" ASC' },
  },
  favorites: {
    'matrimonial_profiles!target_profile_id': { parentCol: 'target_profile_id', childCol: 'id', many: false },
    matrimonial_profiles: { parentCol: 'target_profile_id', childCol: 'id', many: false },
  },
  interest_requests: {
    'users!sender_id': { parentCol: 'sender_id', childCol: 'id', many: false },
    'users!receiver_id': { parentCol: 'receiver_id', childCol: 'id', many: false },
  },
  messages: {
    users: { parentCol: 'sender_id', childCol: 'id', many: false },
    'users!sender_id': { parentCol: 'sender_id', childCol: 'id', many: false },
  },
  abuse_reports: {
    'users!reporter_id': { parentCol: 'reporter_id', childCol: 'id', many: false },
    'users!reported_user_id': { parentCol: 'reported_user_id', childCol: 'id', many: false },
  },
  support_tickets: {
    users: { parentCol: 'user_id', childCol: 'id', many: false },
    ticket_messages: { parentCol: 'id', childCol: 'ticket_id', many: true, orderBy: '"created_at" ASC' },
  },
  verification_requests: {
    users: { parentCol: 'user_id', childCol: 'id', many: false },
  },
};

function cleanEnv(value: string | undefined): string {
  const trimmed = value?.trim() ?? '';
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function requiredServerEnv(name: 'DATABASE_URL'): string {
  const value = cleanEnv(process.env[name]);
  if (!value) {
    throw new Error(`${name} is required. Run \`neon deploy\` or set DATABASE_URL in .env.`);
  }
  return value;
}

let cachedPool: Pool | null = null;
let cachedDatabaseUrl: string | null = null;

export function getDbPool(): Pool {
  const url = requiredServerEnv('DATABASE_URL');
  if (!cachedPool || cachedDatabaseUrl !== url) {
    cachedPool = new Pool({
      connectionString: url,
      max: 5,
      idleTimeoutMillis: 15_000,
    });
    cachedPool.on('error', (err) => {
      console.error('Postgres pool idle error:', err.message);
    });
    try {
      attachDatabasePool(cachedPool);
    } catch (err) {
      console.warn('attachDatabasePool skipped:', err);
    }
    cachedDatabaseUrl = url;
  }
  return cachedPool;
}

async function runQuery(text: string, params: any[] = []): Promise<Row[]> {
  const pool = getDbPool();
  const res = await pool.query(text, params);
  return Array.isArray(res.rows) ? (res.rows as Row[]) : [];
}

let cachedS3: S3Client | null = null;

export function getNeonS3Client(): S3Client {
  if (!cachedS3) {
    const endpoint = cleanEnv(process.env.AWS_ENDPOINT_URL_S3);
    const region = cleanEnv(process.env.AWS_REGION) || 'us-east-2';
    const accessKeyId = cleanEnv(process.env.AWS_ACCESS_KEY_ID);
    const secretAccessKey = cleanEnv(process.env.AWS_SECRET_ACCESS_KEY);

    if (!endpoint || !accessKeyId || !secretAccessKey) {
      throw new Error('Neon Object Storage credentials (AWS_ENDPOINT_URL_S3, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY) are required.');
    }

    cachedS3 = new S3Client({
      region,
      endpoint,
      forcePathStyle: true,
      credentials: { accessKeyId, secretAccessKey },
    });
  }
  return cachedS3;
}

export async function getNeonObject(bucket: string, key: string): Promise<{
  bytes: Uint8Array;
  contentType: string;
} | null> {
  try {
    const s3 = getNeonS3Client();
    const res = await s3.send(
      new GetObjectCommand({
        Bucket: bucket,
        Key: key.replace(/^\/+/, ''),
      }),
    );
    if (!res.Body) return null;
    const bytes = await res.Body.transformToByteArray();
    return {
      bytes,
      contentType: res.ContentType || 'application/octet-stream',
    };
  } catch (err: any) {
    if (err?.name === 'NoSuchKey' || err?.$metadata?.httpStatusCode === 404) {
      return null;
    }
    throw err;
  }
}

function quoteIdent(name: string): string {
  const clean = name.trim();
  if (!IDENTIFIER_RE.test(clean)) {
    throw new Error(`Invalid SQL identifier: "${name}"`);
  }
  return `"${clean}"`;
}

function toQueryError(err: unknown): QueryError {
  if (err && typeof err === 'object') {
    const e = err as Record<string, any>;
    return {
      message: typeof e.message === 'string' ? e.message : 'Database operation failed.',
      code: typeof e.code === 'string' ? e.code : undefined,
      detail: typeof e.detail === 'string' ? e.detail : undefined,
    };
  }
  return { message: String(err ?? 'Database operation failed.') };
}

type ParsedRelation = {
  alias: string;
  targetTable: string;
  fkHint?: string;
  innerSelect: string;
};

type ParsedSelect = {
  selectAll: boolean;
  columns: string[];
  relations: ParsedRelation[];
};

function splitTopLevel(input: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) {
      if (current.trim()) parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function parseSelect(selectExpr?: string): ParsedSelect {
  const trimmed = (selectExpr ?? '*').trim();
  if (!trimmed || trimmed === '*') {
    return { selectAll: true, columns: [], relations: [] };
  }

  let selectAll = false;
  const columns: string[] = [];
  const relations: ParsedRelation[] = [];

  for (const part of splitTopLevel(trimmed)) {
    if (part === '*') {
      selectAll = true;
      continue;
    }

    const parenIdx = part.indexOf('(');
    if (parenIdx !== -1 && part.endsWith(')')) {
      const header = part.slice(0, parenIdx).trim();
      const innerSelect = part.slice(parenIdx + 1, -1).trim();
      let alias = header;
      let targetSpec = header;
      const colonIdx = header.indexOf(':');
      if (colonIdx !== -1) {
        alias = header.slice(0, colonIdx).trim();
        targetSpec = header.slice(colonIdx + 1).trim();
      }
      const bangIdx = targetSpec.indexOf('!');
      const targetTable = bangIdx !== -1 ? targetSpec.slice(0, bangIdx).trim() : targetSpec;
      const fkHint = bangIdx !== -1 ? targetSpec.slice(bangIdx + 1).trim() : undefined;
      relations.push({ alias, targetTable, fkHint, innerSelect });
      continue;
    }

    columns.push(part);
  }

  return { selectAll, columns, relations };
}

function lookupRelation(parentTable: string, rel: ParsedRelation): RelationDef {
  const tableMap = RELATIONS[parentTable];
  if (!tableMap) {
    throw new Error(`No relations configured for table "${parentTable}".`);
  }
  if (rel.fkHint) {
    const hinted = tableMap[`${rel.targetTable}!${rel.fkHint}`];
    if (hinted) return hinted;
  }
  const direct = tableMap[rel.targetTable];
  if (direct) return direct;
  throw new Error(`Unknown relation "${rel.targetTable}${rel.fkHint ? `!${rel.fkHint}` : ''}" on table "${parentTable}".`);
}

async function hydrateRelations(
  parentTable: string,
  rows: Row[],
  relations: ParsedRelation[],
): Promise<void> {
  if (rows.length === 0 || relations.length === 0) return;

  await Promise.all(
    relations.map(async (rel) => {
      const def = lookupRelation(parentTable, rel);
      const parsedChild = parseSelect(rel.innerSelect);

      const parentKeys = Array.from(
        new Set(rows.map((r) => r[def.parentCol]).filter((v) => v !== null && v !== undefined)),
      );

      if (parentKeys.length === 0) {
        for (const row of rows) {
          row[rel.alias] = def.many ? [] : null;
        }
        return;
      }

      const requiredChildCols = new Set<string>(parsedChild.columns);
      const extraJoinCols: string[] = [];
      if (!parsedChild.selectAll) {
        if (!requiredChildCols.has(def.childCol)) {
          requiredChildCols.add(def.childCol);
          extraJoinCols.push(def.childCol);
        }
        for (const nestedRel of parsedChild.relations) {
          const nestedDef = lookupRelation(rel.targetTable, nestedRel);
          if (!requiredChildCols.has(nestedDef.parentCol)) {
            requiredChildCols.add(nestedDef.parentCol);
            extraJoinCols.push(nestedDef.parentCol);
          }
        }
      }

      const colSql = parsedChild.selectAll
        ? '*'
        : Array.from(requiredChildCols).map(quoteIdent).join(', ');
      const orderSql = def.orderBy ? ` ORDER BY ${def.orderBy}` : '';
      const childSql = `SELECT ${colSql} FROM "public".${quoteIdent(rel.targetTable)} WHERE ${quoteIdent(def.childCol)} = ANY($1)${orderSql}`;
      const childRows = await runQuery(childSql, [parentKeys]);

      if (parsedChild.relations.length > 0 && childRows.length > 0) {
        await hydrateRelations(rel.targetTable, childRows, parsedChild.relations);
      }

      const grouped = new Map<any, Row[]>();
      for (const childRow of childRows) {
        const joinKey = childRow[def.childCol];
        const bucket = grouped.get(joinKey);
        if (bucket) bucket.push(childRow);
        else grouped.set(joinKey, [childRow]);
      }

      if (extraJoinCols.length > 0) {
        for (const childRow of childRows) {
          for (const extraCol of extraJoinCols) {
            delete childRow[extraCol];
          }
        }
      }

      for (const row of rows) {
        const matched = grouped.get(row[def.parentCol]) ?? [];
        row[rel.alias] = def.many ? matched : matched[0] ?? null;
      }
    }),
  );
}

type FilterClause =
  | { type: 'eq' | 'neq' | 'ilike' | 'like' | 'gt' | 'gte' | 'lt' | 'lte'; column: string; value: any }
  | { type: 'in'; column: string; values: any[] }
  | { type: 'or'; expression: string };

function parseOrTerm(expr: string, params: any[]): string {
  const trimmed = expr.trim();
  if (trimmed.startsWith('and(') && trimmed.endsWith(')')) {
    const inner = trimmed.slice(4, -1);
    const subParts = splitTopLevel(inner);
    const compiled = subParts.map((part) => parseOrTerm(part, params));
    return `(${compiled.join(' AND ')})`;
  }
  if (trimmed.startsWith('or(') && trimmed.endsWith(')')) {
    const inner = trimmed.slice(3, -1);
    const subParts = splitTopLevel(inner);
    const compiled = subParts.map((part) => parseOrTerm(part, params));
    return `(${compiled.join(' OR ')})`;
  }

  const firstDot = trimmed.indexOf('.');
  if (firstDot === -1) {
    throw new Error(`Invalid filter expression: "${trimmed}"`);
  }
  const secondDot = trimmed.indexOf('.', firstDot + 1);
  if (secondDot === -1) {
    throw new Error(`Invalid filter expression: "${trimmed}"`);
  }

  const column = quoteIdent(trimmed.slice(0, firstDot));
  const op = trimmed.slice(firstDot + 1, secondDot).toLowerCase();
  const rawVal = trimmed.slice(secondDot + 1);

  if (op === 'is') {
    if (rawVal.toLowerCase() === 'null') return `${column} IS NULL`;
    if (rawVal.toLowerCase() === 'true') return `${column} IS TRUE`;
    if (rawVal.toLowerCase() === 'false') return `${column} IS FALSE`;
    throw new Error(`Unsupported IS value: "${rawVal}"`);
  }

  const opMap: Record<string, string> = {
    eq: '=',
    neq: '<>',
    ilike: 'ILIKE',
    like: 'LIKE',
    gt: '>',
    gte: '>=',
    lt: '<',
    lte: '<=',
  };
  const sqlOp = opMap[op];
  if (!sqlOp) {
    throw new Error(`Unsupported filter operator: "${op}"`);
  }

  params.push(rawVal);
  return `${column} ${sqlOp} $${params.length}`;
}

function buildWhereSql(filters: FilterClause[], params: any[]): string {
  if (filters.length === 0) return '';
  const clauses: string[] = [];

  for (const filter of filters) {
    if (filter.type === 'in') {
      if (!Array.isArray(filter.values) || filter.values.length === 0) {
        clauses.push('FALSE');
      } else {
        params.push(filter.values);
        clauses.push(`${quoteIdent(filter.column)} = ANY($${params.length})`);
      }
      continue;
    }

    if (filter.type === 'or') {
      const terms = splitTopLevel(filter.expression).map((term) => parseOrTerm(term, params));
      if (terms.length > 0) {
        clauses.push(`(${terms.join(' OR ')})`);
      }
      continue;
    }

    const col = quoteIdent(filter.column);
    if (filter.value === null) {
      if (filter.type === 'eq') clauses.push(`${col} IS NULL`);
      else if (filter.type === 'neq') clauses.push(`${col} IS NOT NULL`);
      else clauses.push('FALSE');
      continue;
    }

    const opMap = {
      eq: '=',
      neq: '<>',
      ilike: 'ILIKE',
      like: 'LIKE',
      gt: '>',
      gte: '>=',
      lt: '<',
      lte: '<=',
    } as const;
    params.push(filter.value);
    clauses.push(`${col} ${opMap[filter.type]} $${params.length}`);
  }

  return clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
}

function bindParam(column: string, value: any, params: any[]): string {
  if (JSONB_COLUMNS.has(column) && value !== null && value !== undefined) {
    params.push(typeof value === 'string' ? value : JSON.stringify(value));
    return `$${params.length}::jsonb`;
  }
  params.push(value);
  return `$${params.length}`;
}

class NeonQueryBuilder<T = any> implements PromiseLike<QueryResult<T>> {
  private readonly table: string;
  private mode: 'select' | 'insert' | 'update' | 'upsert' | 'delete' = 'select';
  private selectExpr: string | undefined;
  private wantReturning = false;
  private countExact = false;
  private headOnly = false;
  private payloadRows: Row[] = [];
  private updateValues: Row | null = null;
  private onConflictCol: string | undefined;
  private filters: FilterClause[] = [];
  private orders: Array<{ column: string; ascending: boolean }> = [];
  private limitValue: number | null = null;
  private singleMode: 'none' | 'single' | 'maybeSingle' = 'none';

  constructor(table: string) {
    quoteIdent(table);
    this.table = table;
  }

  select(columns?: string, options?: { count?: 'exact'; head?: boolean }): this {
    this.selectExpr = columns ?? '*';
    this.wantReturning = true;
    if (options?.count === 'exact') this.countExact = true;
    if (options?.head) this.headOnly = true;
    return this;
  }

  insert(rows: Row | Row[]): this {
    this.mode = 'insert';
    this.payloadRows = Array.isArray(rows) ? rows : [rows];
    return this;
  }

  update(values: Row): this {
    this.mode = 'update';
    this.updateValues = values;
    return this;
  }

  upsert(rows: Row | Row[], options?: { onConflict?: string }): this {
    this.mode = 'upsert';
    this.payloadRows = Array.isArray(rows) ? rows : [rows];
    this.onConflictCol = options?.onConflict;
    return this;
  }

  delete(): this {
    this.mode = 'delete';
    return this;
  }

  eq(column: string, value: any): this {
    this.filters.push({ type: 'eq', column, value });
    return this;
  }

  neq(column: string, value: any): this {
    this.filters.push({ type: 'neq', column, value });
    return this;
  }

  in(column: string, values: any[]): this {
    this.filters.push({ type: 'in', column, values });
    return this;
  }

  ilike(column: string, value: string): this {
    this.filters.push({ type: 'ilike', column, value });
    return this;
  }

  like(column: string, value: string): this {
    this.filters.push({ type: 'like', column, value });
    return this;
  }

  gt(column: string, value: any): this {
    this.filters.push({ type: 'gt', column, value });
    return this;
  }

  gte(column: string, value: any): this {
    this.filters.push({ type: 'gte', column, value });
    return this;
  }

  lt(column: string, value: any): this {
    this.filters.push({ type: 'lt', column, value });
    return this;
  }

  lte(column: string, value: any): this {
    this.filters.push({ type: 'lte', column, value });
    return this;
  }

  or(expression: string): this {
    this.filters.push({ type: 'or', expression });
    return this;
  }

  order(column: string, options?: { ascending?: boolean }): this {
    this.orders.push({ column, ascending: options?.ascending !== false });
    return this;
  }

  limit(n: number): this {
    this.limitValue = Math.max(0, Math.floor(n));
    return this;
  }

  single(): NeonQueryBuilder<any> {
    this.singleMode = 'single';
    return this as unknown as NeonQueryBuilder<any>;
  }

  maybeSingle(): NeonQueryBuilder<any> {
    this.singleMode = 'maybeSingle';
    return this as unknown as NeonQueryBuilder<any>;
  }

  private async execute(): Promise<QueryResult<T>> {
    try {
      const tableSql = `"public".${quoteIdent(this.table)}`;

      if (this.mode === 'select') {
        const params: any[] = [];
        const whereSql = buildWhereSql(this.filters, params);

        if (this.headOnly && this.countExact) {
          const countRows = await runQuery(`SELECT COUNT(*)::int AS cnt FROM ${tableSql}${whereSql}`, params);
          return { data: null as unknown as T, count: Number(countRows[0]?.cnt ?? 0), error: null };
        }

        const parsed = parseSelect(this.selectExpr);
        const requiredCols = new Set<string>(parsed.columns);
        const extraJoinCols: string[] = [];
        if (!parsed.selectAll) {
          for (const rel of parsed.relations) {
            const def = lookupRelation(this.table, rel);
            if (!requiredCols.has(def.parentCol)) {
              requiredCols.add(def.parentCol);
              extraJoinCols.push(def.parentCol);
            }
          }
        }

        const colSql = parsed.selectAll ? '*' : Array.from(requiredCols).map(quoteIdent).join(', ');
        const orderSql =
          this.orders.length > 0
            ? ` ORDER BY ${this.orders.map((o) => `${quoteIdent(o.column)} ${o.ascending ? 'ASC' : 'DESC'}`).join(', ')}`
            : '';
        const limitSql = this.limitValue !== null ? ` LIMIT ${this.limitValue}` : '';

        const rows = await runQuery(`SELECT ${colSql} FROM ${tableSql}${whereSql}${orderSql}${limitSql}`, params);

        if (parsed.relations.length > 0 && rows.length > 0) {
          await hydrateRelations(this.table, rows, parsed.relations);
        }

        if (extraJoinCols.length > 0) {
          for (const row of rows) {
            for (const col of extraJoinCols) delete row[col];
          }
        }

        return this.finalizeRows(rows, this.countExact ? rows.length : null);
      }

      if (this.mode === 'insert' || this.mode === 'upsert') {
        if (this.payloadRows.length === 0) {
          return this.finalizeRows([], null);
        }
        const colSet = new Set<string>();
        for (const row of this.payloadRows) {
          for (const [k, v] of Object.entries(row)) {
            if (v !== undefined) colSet.add(k);
          }
        }
        const cols = Array.from(colSet);
        if (cols.length === 0) {
          throw new Error(`No columns provided for ${this.mode} on "${this.table}".`);
        }

        const params: any[] = [];
        const valueGroups = this.payloadRows.map((row) => {
          const vals = cols.map((col) => {
            if (row[col] === undefined) return 'DEFAULT';
            return bindParam(col, row[col], params);
          });
          return `(${vals.join(', ')})`;
        });

        let conflictSql = '';
        if (this.mode === 'upsert') {
          const conflictCol = this.onConflictCol ?? 'id';
          const conflictCols = conflictCol.split(',').map((c) => c.trim()).filter(Boolean);
          const conflictIdent = conflictCols.map(quoteIdent).join(', ');
          const updateCols = cols.filter((c) => !conflictCols.includes(c));
          conflictSql =
            updateCols.length > 0
              ? ` ON CONFLICT (${conflictIdent}) DO UPDATE SET ${updateCols.map((c) => `${quoteIdent(c)} = EXCLUDED.${quoteIdent(c)}`).join(', ')}`
              : ` ON CONFLICT (${conflictIdent}) DO NOTHING`;
        }

        const returningSql = this.wantReturning ? ' RETURNING *' : '';
        const rows = await runQuery(
          `INSERT INTO ${tableSql} (${cols.map(quoteIdent).join(', ')}) VALUES ${valueGroups.join(', ')}${conflictSql}${returningSql}`,
          params,
        );

        if (this.wantReturning && rows.length > 0) {
          const parsed = parseSelect(this.selectExpr);
          if (parsed.relations.length > 0) {
            await hydrateRelations(this.table, rows, parsed.relations);
          }
          if (!parsed.selectAll && parsed.columns.length > 0) {
            const allowed = new Set([...parsed.columns, ...parsed.relations.map((r) => r.alias)]);
            for (const row of rows) {
              for (const k of Object.keys(row)) {
                if (!allowed.has(k)) delete row[k];
              }
            }
          }
        }

        return this.finalizeRows(rows, null);
      }

      if (this.mode === 'update') {
        const entries = Object.entries(this.updateValues ?? {}).filter(([, v]) => v !== undefined);
        if (entries.length === 0) {
          return this.finalizeRows([], null);
        }
        const params: any[] = [];
        const setSql = entries
          .map(([col, val]) => `${quoteIdent(col)} = ${bindParam(col, val, params)}`)
          .join(', ');
        const whereSql = buildWhereSql(this.filters, params);
        const returningSql = this.wantReturning ? ' RETURNING *' : '';
        const rows = await runQuery(`UPDATE ${tableSql} SET ${setSql}${whereSql}${returningSql}`, params);

        if (this.wantReturning && rows.length > 0) {
          const parsed = parseSelect(this.selectExpr);
          if (parsed.relations.length > 0) {
            await hydrateRelations(this.table, rows, parsed.relations);
          }
          if (!parsed.selectAll && parsed.columns.length > 0) {
            const allowed = new Set([...parsed.columns, ...parsed.relations.map((r) => r.alias)]);
            for (const row of rows) {
              for (const k of Object.keys(row)) {
                if (!allowed.has(k)) delete row[k];
              }
            }
          }
        }

        return this.finalizeRows(rows, null);
      }

      if (this.mode === 'delete') {
        const params: any[] = [];
        const whereSql = buildWhereSql(this.filters, params);
        const returningSql = this.wantReturning ? ' RETURNING *' : '';
        const rows = await runQuery(`DELETE FROM ${tableSql}${whereSql}${returningSql}`, params);
        return this.finalizeRows(rows, null);
      }

      return { data: null, error: { message: 'Unsupported query mode.' } };
    } catch (err) {
      return { data: null, error: toQueryError(err) };
    }
  }

  private finalizeRows(rows: Row[], count: number | null): QueryResult<T> {
    if (this.singleMode === 'single') {
      if (rows.length === 0) {
        return { data: null, error: { message: `No row returned from "${this.table}".`, code: 'PGRST116' }, count };
      }
      return { data: rows[0] as T, error: null, count };
    }
    if (this.singleMode === 'maybeSingle') {
      return { data: (rows[0] ?? null) as T, error: null, count };
    }
    return { data: rows as T, error: null, count };
  }

  then<TResult1 = QueryResult<T>, TResult2 = never>(
    onfulfilled?: ((value: QueryResult<T>) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return this.execute().then(onfulfilled, onrejected);
  }
}

class NeonS3BucketClient {
  private readonly bucket: string;

  constructor(bucket: string) {
    this.bucket = bucket;
  }

  async upload(
    key: string,
    file: File | Blob | Buffer | ArrayBuffer | Uint8Array,
  ): Promise<QueryResult<{ key: string; url: string }>> {
    try {
      const s3 = getNeonS3Client();
      const normalizedKey = key.replace(/^\/+/, '');
      let body: Uint8Array;
      let contentType: string | undefined;

      if (file instanceof Uint8Array) {
        body = file;
      } else if (file instanceof ArrayBuffer) {
        body = new Uint8Array(file);
      } else {
        contentType = file.type || undefined;
        body = new Uint8Array(await file.arrayBuffer());
      }

      await s3.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: normalizedKey,
          Body: body,
          ContentType: contentType || 'application/octet-stream',
        }),
      );

      const url = normalizedKey.includes('/website-branding/')
        ? `/api/storage/branding?key=${encodeURIComponent(normalizedKey)}`
        : createSignedStorageUrl(this.bucket, normalizedKey, 60 * 60);

      return {
        data: { key: normalizedKey, url },
        error: null,
      };
    } catch (err) {
      return { data: null, error: toQueryError(err) };
    }
  }

  async createSignedUrl(
    key: string,
    expiresInSeconds = 900,
  ): Promise<QueryResult<{ signedUrl: string }>> {
    try {
      const normalizedKey = key.replace(/^\/+/, '');
      const signedUrl = createSignedStorageUrl(this.bucket, normalizedKey, expiresInSeconds);
      return { data: { signedUrl }, error: null };
    } catch (err) {
      return { data: null, error: toQueryError(err) };
    }
  }

  async createPresignedS3Url(
    key: string,
    expiresInSeconds = 900,
  ): Promise<QueryResult<{ signedUrl: string }>> {
    try {
      const s3 = getNeonS3Client();
      const normalizedKey = key.replace(/^\/+/, '');
      const signedUrl = await getSignedUrl(
        s3,
        new GetObjectCommand({ Bucket: this.bucket, Key: normalizedKey }),
        { expiresIn: Math.max(60, Math.min(3600, expiresInSeconds)) },
      );
      return { data: { signedUrl }, error: null };
    } catch (err) {
      return { data: null, error: toQueryError(err) };
    }
  }

  async remove(keyOrKeys: string | string[]): Promise<QueryResult<null>> {
    try {
      const keys = (Array.isArray(keyOrKeys) ? keyOrKeys : [keyOrKeys])
        .map((k) => k?.replace(/^\/+/, ''))
        .filter(Boolean);
      if (keys.length === 0) return { data: null, error: null };
      const s3 = getNeonS3Client();
      await s3.send(
        new DeleteObjectsCommand({
          Bucket: this.bucket,
          Delete: { Objects: keys.map((Key) => ({ Key })) },
        }),
      );
      return { data: null, error: null };
    } catch (err) {
      return { data: null, error: toQueryError(err) };
    }
  }
}

export const dbAdmin = {
  database: {
    from<T = any[]>(table: string) {
      return new NeonQueryBuilder<T>(table);
    },
    async rpc<T = any>(fnName: string, args: Record<string, any> = {}): Promise<QueryResult<T>> {
      try {
        const signature = RPC_SIGNATURES[fnName];
        if (!signature) {
          throw new Error(`Unknown RPC function: "${fnName}"`);
        }
        const params = signature.map((argName) => args[argName]);
        const placeholders = params.map((_, idx) => `$${idx + 1}`).join(', ');
        const rows = await runQuery(
          `SELECT "public".${quoteIdent(fnName)}(${placeholders}) AS result`,
          params,
        );
        return { data: (rows[0]?.result ?? null) as T, error: null };
      } catch (err) {
        return { data: null, error: toQueryError(err) };
      }
    },
  },
  storage: {
    from(bucket: string) {
      return new NeonS3BucketClient(bucket);
    },
  },
  emails: {
    async send(payload: {
      to: string;
      subject: string;
      html: string;
      from?: string;
    }): Promise<QueryResult<{ id: string }>> {
      const apiKey = process.env.RESEND_API_KEY?.trim();
      if (!apiKey) {
        return { data: null, error: { message: 'Transactional email provider (RESEND_API_KEY) is not configured.' } };
      }
      try {
        const res = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            from: payload.from ?? process.env.EMAIL_FROM ?? 'TRUEPAIR <onboarding@resend.dev>',
            to: [payload.to],
            subject: payload.subject,
            html: payload.html,
          }),
        });
        const json = await res.json().catch(() => ({}));
        if (!res.ok) {
          return { data: null, error: { message: json?.message || `Email send failed (${res.status}).` } };
        }
        return { data: { id: String(json?.id ?? 'sent') }, error: null };
      } catch (err) {
        return { data: null, error: toQueryError(err) };
      }
    },
  },
};
