import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { Pool } from 'pg';

function loadEnvLocal() {
  for (const name of ['.env', '.env.local']) {
    const envPath = path.resolve(process.cwd(), name);
    if (!fs.existsSync(envPath)) continue;
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim();
      const val = trimmed.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
      if (!process.env[key] && val) process.env[key] = val;
    }
  }
}

function splitSqlStatements(sql) {
  const statements = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let dollarTag = null;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (!inSingle && !inDouble && !dollarTag && ch === '-' && next === '-') {
      while (i < sql.length && sql[i] !== '\n') i++;
      current += '\n';
      continue;
    }

    if (!inSingle && !inDouble && ch === '$') {
      const rest = sql.slice(i);
      const match = rest.match(/^\$[A-Za-z0-9_]*\$/);
      if (match) {
        const tag = match[0];
        if (!dollarTag) dollarTag = tag;
        else if (dollarTag === tag) dollarTag = null;
        current += tag;
        i += tag.length - 1;
        continue;
      }
    }

    if (!dollarTag && !inDouble && ch === "'") {
      if (inSingle && next === "'") {
        current += "''";
        i++;
        continue;
      }
      inSingle = !inSingle;
    } else if (!dollarTag && !inSingle && ch === '"') {
      inDouble = !inDouble;
    }

    if (!inSingle && !inDouble && !dollarTag && ch === ';') {
      if (current.trim()) statements.push(current.trim());
      current = '';
      continue;
    }

    current += ch;
  }

  if (current.trim()) statements.push(current.trim());
  return statements;
}

function unescapePgCopyField(raw) {
  if (raw === '\\N') return null;
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === '\\' && i + 1 < raw.length) {
      const next = raw[++i];
      switch (next) {
        case 'b': out += '\b'; break;
        case 'f': out += '\f'; break;
        case 'n': out += '\n'; break;
        case 'r': out += '\r'; break;
        case 't': out += '\t'; break;
        case 'v': out += '\v'; break;
        case '\\': out += '\\'; break;
        default: out += next; break;
      }
    } else {
      out += raw[i];
    }
  }
  return out;
}

function sqlLiteral(val) {
  if (val === null) return 'NULL';
  return "'" + val.replace(/'/g, "''") + "'";
}

async function restoreBackup(pool, backupPath) {
  const rawBuf = fs.readFileSync(backupPath);
  const content = backupPath.endsWith('.gz')
    ? zlib.gunzipSync(rawBuf).toString('utf8')
    : rawBuf.toString('utf8');

  const lines = content.split(/\r?\n/);
  const tables = new Map();
  let current = null;

  for (const line of lines) {
    const match = line.match(/^COPY (public\.[a-z_]+) \((.+)\) FROM stdin;$/);
    if (match) {
      current = { name: match[1], columns: match[2], rows: [] };
      tables.set(current.name, current);
      continue;
    }
    if (current) {
      if (line === '\\.') {
        current = null;
        continue;
      }
      current.rows.push(line);
    }
  }

  const order = [
    'public.users',
    'public.subscription_plans',
    'public.system_settings',
    'public.cms_contents',
    'public.receiving_accounts',
    'public.coupons',
    'public.admin_audit_logs',
    'public.matrimonial_profiles',
    'public.user_subscriptions',
    'public.invoices',
    'public.payment_proofs',
    'public.verification_requests',
    'public.notifications',
    'public.conversations',
    'public.abuse_reports',
    'public.support_tickets',
    'public.profile_photos',
    'public.education_careers',
    'public.lifestyles',
    'public.family_infos',
    'public.partner_preferences',
    'public.privacy_settings',
    'public.favorites',
    'public.interest_requests',
    'public.messages',
    'public.ticket_messages',
  ];

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM public.subscription_plans');
    await client.query('DELETE FROM public.system_settings');

    let imported = 0;
    for (const tableName of order) {
      const tbl = tables.get(tableName);
      if (!tbl || tbl.rows.length === 0) continue;
      for (const rawRow of tbl.rows) {
        const fields = rawRow.split('\t').map(unescapePgCopyField);
        const values = fields.map(sqlLiteral).join(', ');
        await client.query(
          `INSERT INTO ${tableName} (${tbl.columns}) VALUES (${values}) ON CONFLICT (id) DO NOTHING`,
        );
        imported++;
      }
    }

    // Sync any registered bureaus saved in cms_contents into public.marriage_bureaus
    const cmsRes = await client.query(
      "SELECT data FROM public.cms_contents WHERE key = 'marriage_bureaus_registry' LIMIT 1",
    );
    const items = cmsRes.rows[0]?.data?.items;
    if (Array.isArray(items)) {
      for (const b of items) {
        if (!b?.id || !b?.bureauCode || !b?.name) continue;
        await client.query(
          `INSERT INTO public.marriage_bureaus (
            id, bureau_code, owner_user_id, name, owner_name, email, phone, whatsapp_number,
            country, state_province, city, service_cities, address, registration_number,
            description, specializations, rishta_scope, approval_status, is_verified, created_at, updated_at
          ) VALUES (
            $1, $2, $3, $4, $5, $6, $7, $8,
            $9, $10, $11, $12, $13, $14,
            $15, $16, $17, $18, $19, COALESCE($20::timestamptz, NOW()), COALESCE($21::timestamptz, NOW())
          ) ON CONFLICT (id) DO NOTHING`,
          [
            b.id,
            b.bureauCode,
            b.ownerUserId ?? null,
            b.name,
            b.ownerName ?? 'Bureau Admin',
            b.email ?? '',
            b.phone ?? '',
            b.whatsappNumber ?? b.phone ?? null,
            b.country ?? 'Pakistan',
            b.stateProvince ?? null,
            b.city ?? 'Lahore',
            Array.isArray(b.serviceCities) ? b.serviceCities : [],
            b.address ?? '',
            b.registrationNumber ?? null,
            b.description ?? null,
            Array.isArray(b.specializations) ? b.specializations : [],
            b.rishtaScope === 'BUREAU_PRIORITY' ? 'BUREAU_PRIORITY' : 'ALL_PLATFORM',
            ['PENDING', 'APPROVED', 'REJECTED', 'SUSPENDED'].includes(b.approvalStatus) ? b.approvalStatus : 'APPROVED',
            Boolean(b.isVerified),
            b.createdAt ?? null,
            b.updatedAt ?? null,
          ],
        );
      }
    }

    await client.query(
      'UPDATE public.users SET bureau_id = assigned_consultant_id WHERE assigned_consultant_id IS NOT NULL AND bureau_id IS NULL',
    );
    await client.query(
      'UPDATE public.matrimonial_profiles mp SET bureau_id = u.bureau_id FROM public.users u WHERE mp.user_id = u.id AND u.bureau_id IS NOT NULL AND mp.bureau_id IS NULL',
    );

    await client.query('COMMIT');
    console.log(`Restored ${imported} backup rows and synced marriage_bureaus.`);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function main() {
  loadEnvLocal();
  const databaseUrl = (process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL)?.trim();
  if (!databaseUrl) {
    console.error('ERROR: DATABASE_URL_UNPOOLED / DATABASE_URL is not set. Run `neon deploy` first.');
    process.exit(1);
  }

  const restoreIdx = process.argv.indexOf('--restore');
  const restorePath = restoreIdx !== -1 ? process.argv[restoreIdx + 1] : null;

  const pool = new Pool({ connectionString: databaseUrl });
  try {
    await pool.query(
      'CREATE TABLE IF NOT EXISTS public.schema_migrations (version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())',
    );

    const roleCheck = await pool.query("SELECT 1 FROM pg_roles WHERE rolname = 'anon'");
    const hasPostgrestRoles = roleCheck.rowCount > 0;

    const appliedRes = await pool.query('SELECT version FROM public.schema_migrations');
    const applied = new Set(appliedRes.rows.map((r) => r.version));

    const migrationsDir = path.resolve(process.cwd(), 'migrations');
    const files = fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort();

    for (const file of files) {
      if (applied.has(file)) {
        console.log(`Skipping already applied migration: ${file}`);
        continue;
      }

      const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
      const statements = splitSqlStatements(sql);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        for (const stmt of statements) {
          if (!hasPostgrestRoles && (/\b(anon|authenticated|project_admin)\b/i.test(stmt) || /ENABLE\s+ROW\s+LEVEL\s+SECURITY/i.test(stmt))) {
            continue;
          }
          await client.query(stmt);
        }
        await client.query('INSERT INTO public.schema_migrations (version) VALUES ($1)', [file]);
        await client.query('COMMIT');
        console.log(`Applied migration: ${file}`);
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${file} failed: ${err.message}`);
      } finally {
        client.release();
      }
    }

    if (restorePath) {
      await restoreBackup(pool, restorePath);
    }

    const counts = await pool.query(
      "SELECT 'users' AS tbl, count(*)::int AS cnt FROM public.users UNION ALL SELECT 'matrimonial_profiles', count(*)::int FROM public.matrimonial_profiles UNION ALL SELECT 'marriage_bureaus', count(*)::int FROM public.marriage_bureaus UNION ALL SELECT 'subscription_plans', count(*)::int FROM public.subscription_plans",
    );
    console.log('Neon Postgres verification counts:', counts.rows);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
