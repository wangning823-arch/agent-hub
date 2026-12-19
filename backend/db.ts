/**
 * 数据库模块 - 使用 Node 内置的 node:sqlite 管理 SQLite 数据库
 *
 * 历史背景：早期使用 sql.js（SQLite 编译成 WASM）。WASM 堆一旦损坏，进程内所有 SQL
 * 都会抛 "memory access out of bounds"，只能重启进程恢复（历史上反复出现，单次进程
 * 曾产生 6 万+ 条错误日志）。改为原生 SQLite 后：
 *   - 语句提交即写入文件，不再有 export() 整库重写（原来每次 18MB）
 *   - 没有 WASM，也就没有内存越界这一类故障
 * 为避免改动全项目 300+ 处 sql.js 风格调用，这里保留同名 API 的薄适配层。
 */
import { DatabaseSync, StatementSync } from 'node:sqlite';
import * as path from 'path';
import * as fs from 'fs';
import crypto from 'crypto';
import { hashPassword } from './crypto-utils';

const dataDir: string = path.join(__dirname, '..', 'data');
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

const dbPath: string = path.join(dataDir, 'agent-hub.db');
const tokenStatsDbPath: string = path.join(dataDir, 'token-stats.db');

// ==================== sql.js 兼容适配层 ====================

/** 与 sql.js exec() 一致：每个产生结果集的语句对应一项 */
interface QueryExecResult {
  columns: string[];
  values: unknown[][];
}

/**
 * 参数归一化：sql.js 允许绑定 boolean（存成 1/0），node:sqlite 只接受
 * number/string/null/bits 等，这里统一转换以保持行为一致。
 */
function toSqlParams(params: readonly unknown[]): unknown[] {
  return params.map((p) => (typeof p === 'boolean' ? (p ? 1 : 0) : p));
}

/** 与 sql.js Statement 一致的子集：bind/step/get/reset/free + 常用透传 */
class CompatStatement {
  private readonly real: StatementSync;
  private pendingParams: unknown[] | null = null;
  private iterator: Iterator<unknown> | null = null;
  private currentRow: unknown[] | null = null;
  private closed = false;

  constructor(real: StatementSync) {
    this.real = real;
    // sql.js 的 step()/get() 返回按列顺序的数组，node:sqlite 默认返回对象
    real.setReturnArrays(true);
  }

  /** 绑定参数，供后续 step() 使用 */
  bind(params: unknown[]): boolean {
    this.pendingParams = toSqlParams(params);
    return true;
  }

  /** 前进一行；没有更多行时返回 false */
  step(): boolean {
    if (this.closed) return false;
    if (!this.iterator) {
      const params = this.pendingParams ?? [];
      this.pendingParams = null;
      this.iterator = this.real.iterate(...(params as never[])) as unknown as Iterator<unknown>;
    }
    const next = this.iterator.next();
    if (next.done) {
      this.currentRow = null;
      return false;
    }
    this.currentRow = next.value as unknown[];
    return true;
  }

  /** 当前行的值（按列顺序）；没有当前行时返回 undefined */
  get(params?: unknown[]): unknown[] | undefined {
    if (params) {
      this.bind(params);
      if (!this.step()) return undefined;
    }
    return this.currentRow ?? undefined;
  }

  /** 回到开头重新迭代 */
  reset(): void {
    this.iterator = null;
    this.currentRow = null;
  }

  /** 释放语句（node:sqlite 未暴露显式 close，置空后交给 GC） */
  free(): boolean {
    this.closed = true;
    this.iterator = null;
    this.pendingParams = null;
    this.currentRow = null;
    return true;
  }

  // ---- 以下直接透传给底层语句 ----
  all(...params: unknown[]): unknown[][] {
    return this.real.all(...(toSqlParams(params) as never[])) as unknown as unknown[][];
  }

  run(...params: unknown[]): unknown {
    return this.real.run(...(toSqlParams(params) as never[]));
  }

  columns() {
    return this.real.columns();
  }
}

/** 与 sql.js Database 一致的子集：exec/run/prepare/export/close */
class CompatDatabase {
  private readonly handle: DatabaseSync;

  constructor(file: string) {
    this.handle = new DatabaseSync(file);
  }

  /**
   * 与 sql.js exec() 语义一致：执行 SQL（支持多条语句），
   * 返回每个产生结果集的语句的 { columns, values }；没有结果集时返回 []。
   */
  exec(sql: string, params?: unknown[]): QueryExecResult[] {
    if (params && params.length > 0) {
      const args = toSqlParams(params) as never[];
      const stmt = this.handle.prepare(sql);
      const columns = stmt.columns();
      if (columns.length === 0) {
        stmt.run(...args);
        return [];
      }
      stmt.setReturnArrays(true);
      return [{ columns: columns.map((c) => c.name), values: stmt.all(...args) as unknown as unknown[][] }];
    }

    // 无参数：第一条语句若产生结果集就直接取（常见查询只需编译一次）；
    // 否则交给 exec 统一执行——它支持一条 SQL 里包含多条语句（建表/迁移脚本）。
    try {
      const stmt = this.handle.prepare(sql);
      const columns = stmt.columns();
      if (columns.length > 0) {
        stmt.setReturnArrays(true);
        return [{ columns: columns.map((c) => c.name), values: stmt.all() as unknown as unknown[][] }];
      }
    } catch (_e) {
      // 语法错误等统一交给下面的 exec 抛出，保证报错信息一致
    }
    this.handle.exec(sql);
    return [];
  }

  /** 执行写语句，返回影响行数（sql.js 的 run 返回 void，这里额外返回 changes 供调用方使用） */
  run(sql: string, params?: unknown[]): { changes: number; lastInsertRowid: number | bigint } {
    const stmt = this.handle.prepare(sql);
    const result = params && params.length > 0
      ? stmt.run(...(toSqlParams(params) as never[]))
      : stmt.run();
    return { changes: Number(result.changes), lastInsertRowid: result.lastInsertRowid };
  }

  prepare(sql: string): CompatStatement {
    return new CompatStatement(this.handle.prepare(sql));
  }

  /** 导出整个数据库的字节快照（仅备份用；日常写入由 SQLite 直接落盘） */
  export(): Uint8Array {
    return (this.handle as unknown as { serialize(): Uint8Array }).serialize();
  }

  close(): void {
    if (this.handle.isOpen) this.handle.close();
  }
}

function closeQuietly(target: CompatDatabase | null): void {
  if (!target) return;
  try {
    target.close();
  } catch (_e) {
    /* 已关闭或句柄异常，忽略 */
  }
}

let db: CompatDatabase | null = null;
let tokenStatsDb: CompatDatabase | null = null;

// ========== 数据库自愈（文件级故障时自动重开连接）==========
// 原生 SQLite 下语句失败通常是文件/句柄层面的问题（磁盘、句柄失效），
// 重新打开文件即可恢复；用冷却与熔断避免反复重开。
let recovering = false;
let lastRecoverAt = 0;
let consecutiveRecoverFails = 0;
let circuitOpenUntil = 0; // 熔断截止时间戳

const RECOVER_COOLDOWN_MS = 30_000; // 两次重开之间的最小间隔
const MAX_RECOVER_FAILS = 3; // 连续失败达到该次数后熔断
const CIRCUIT_OPEN_MS = 5 * 60_000; // 熔断时长

// 只有这一类错误才触发自愈；普通 SQL 错误（no such table / UNIQUE constraint 等）不触发
const RECOVERABLE_DB_ERROR_PATTERNS = [
  'file is not a database',
  'database disk image is malformed',
  'database corruption',
  'disk I/O error',
  'unable to open database file',
  'attempt to write a readonly database',
  'out of memory',
];

async function recoverFromBackup(): Promise<boolean> {
  const backupDir = path.join(dataDir, 'backups');
  if (!fs.existsSync(backupDir)) return false;

  // 按文件名倒序找最新的备份（格式：agent-hub-YYYY-MM-DD.db）
  const files = fs.readdirSync(backupDir)
    .filter(f => f.startsWith('agent-hub-') && f.endsWith('.db'))
    .sort()
    .reverse();

  for (const file of files) {
    const backupPath = path.join(backupDir, file);
    let test: CompatDatabase | null = null;
    try {
      // 先确认备份本身可读且有用户数据
      test = new CompatDatabase(backupPath);
      const result = test.exec('SELECT COUNT(*) FROM users');
      const count = result.length > 0 ? (result[0].values[0][0] as number) : 0;
      test.close();
      test = null;
      if (count === 0) continue;

      // 用备份覆盖主库：先换出旧文件（保留现场），再原子替换
      closeQuietly(db);
      db = null;
      if (fs.existsSync(dbPath)) {
        const quarantine = `${dbPath}.corrupt-${Date.now()}`;
        try {
          fs.renameSync(dbPath, quarantine);
          console.warn(`[数据库恢复] 原数据库已保留为 ${quarantine}`);
        } catch (_e) { /* 保留失败不阻断恢复 */ }
      }
      const restoreTmp = dbPath + '.restore';
      fs.copyFileSync(backupPath, restoreTmp);
      fs.renameSync(restoreTmp, dbPath);
      db = new CompatDatabase(dbPath);
      db.exec('SELECT COUNT(*) FROM users');
      console.log(`[数据库恢复] 从备份 ${file} 恢复成功，用户数: ${count}`);
      return true;
    } catch (e) {
      closeQuietly(test);
      console.warn(`[数据库恢复] 备份 ${file} 不可用:`, (e as Error).message);
    }
  }
  return false;
}

const DEFAULT_ADMIN_USERNAME = 'admin';
const DEFAULT_ADMIN_PASSWORD = 'admin2026';

// 全新部署（无任何用户）时创建内置管理员，便于 clone 后直接登录
function seedDefaultAdmin(_db: CompatDatabase): void {
  try {
    const result = _db.exec('SELECT COUNT(*) FROM users');
    const count = result.length > 0 ? (result[0].values[0][0] as number) : 0;
    if (count > 0) return;

    const homeDir = path.join(process.env.HOME || '/root', 'users', DEFAULT_ADMIN_USERNAME);
    if (!fs.existsSync(homeDir)) {
      fs.mkdirSync(homeDir, { recursive: true });
    }

    const userId = `user_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    const now = new Date().toISOString();
    _db.run(
      `INSERT INTO users (id, username, password_hash, role, home_dir, display_name, is_active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      [
        userId,
        DEFAULT_ADMIN_USERNAME,
        hashPassword(DEFAULT_ADMIN_PASSWORD),
        'admin',
        homeDir,
        DEFAULT_ADMIN_USERNAME,
        now,
        now,
      ]
    );
    console.log(`[数据库初始化] 未发现用户，已创建默认管理员 ${DEFAULT_ADMIN_USERNAME}`);
  } catch (e) {
    console.error('[数据库初始化] 创建默认管理员失败:', (e as Error).message);
  }
}

async function initDb(): Promise<CompatDatabase> {
  // 清理上一次异常退出可能留下的临时文件
  for (const tmp of [dbPath + '.tmp', dbPath + '.restore', tokenStatsDbPath + '.tmp']) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch (_e) { /* 忽略 */ }
  }

  // 打开主数据库（文件不存在时由 SQLite 直接创建）
  try {
    db = new CompatDatabase(dbPath);
    const result = db.exec('SELECT COUNT(*) FROM users');
    const count = result.length > 0 ? (result[0].values[0][0] as number) : 0;
    if (count === 0) {
      // users 表为空，可能数据库被重建了，尝试从备份恢复
      console.warn('[数据库] users 表为空，尝试从备份恢复...');
      const recovered = await recoverFromBackup();
      if (!recovered) {
        console.warn('[数据库] 无可用备份，将使用空数据库');
      }
    }
  } catch (e) {
    const message = (e as Error).message || String(e);
    if (message.includes('no such table')) {
      // 全新文件或尚未建表：保持连接，交给下面的建表流程
      console.log('[数据库] 未发现 users 表，将初始化数据库结构');
    } else {
      // 文件损坏：先尝试从备份恢复
      console.error('[数据库] 打开或读取数据库失败，尝试从备份恢复:', message);
      closeQuietly(db);
      db = null;
      const recovered = await recoverFromBackup();
      if (!recovered) {
        console.warn('[数据库] 无可用备份，将创建新数据库');
        // 损坏的文件必须先移开，否则新建的库无法写入
        if (fs.existsSync(dbPath)) {
          const quarantine = `${dbPath}.corrupt-${Date.now()}`;
          try {
            fs.renameSync(dbPath, quarantine);
            console.warn(`[数据库] 原数据库已保留为 ${quarantine}`);
          } catch (_e) { /* 保留失败则直接覆盖 */ }
        }
      }
    }
  }

  // db 已初始化，以下所有 db 使用都是安全的
  if (!db) {
    console.warn('[数据库] 无可用数据库，创建新数据库...');
    db = new CompatDatabase(dbPath);
  }
  // 用局部变量遮蔽外层 nullable db，消除后续 TS18047 错误
  const _db: CompatDatabase = db;

  _db.run(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      workdir TEXT NOT NULL,
      agent_type TEXT DEFAULT 'claude-code',
      agent_name TEXT DEFAULT 'unknown',
      conversation_id TEXT,
      title TEXT,
      options TEXT DEFAULT '{}',
      is_pinned INTEGER DEFAULT 0,
      is_archived INTEGER DEFAULT 0,
      tags TEXT DEFAULT '[]',
      subtasks TEXT DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);

  _db.run(`
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      time TEXT NOT NULL,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    )
  `);

  _db.run(`
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      workdir TEXT NOT NULL,
      agent_type TEXT DEFAULT 'claude-code',
      mode TEXT DEFAULT 'auto',
      model TEXT,
      effort TEXT DEFAULT 'high',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_session_id TEXT,
      last_used_at TEXT NOT NULL
    )
  `);

  _db.run(`CREATE INDEX IF NOT EXISTS idx_messages_session_id ON messages(session_id)`);
  _db.run(`CREATE INDEX IF NOT EXISTS idx_sessions_updated_at ON sessions(updated_at)`);

  // 模型管理表
  _db.run(`
    CREATE TABLE IF NOT EXISTS providers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      npm_package TEXT DEFAULT '',
      base_url TEXT NOT NULL,
      base_url_anthropic TEXT DEFAULT '',
      api_key TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);

  // 增量迁移：给已有的 providers 表添加 base_url_anthropic 列
  try {
    const cols = _db.exec("PRAGMA table_info(providers)");
    if (cols.length > 0) {
      const colNames = cols[0].values.map((row: any[]) => row[1]);
      if (!colNames.includes('base_url_anthropic')) {
        _db.run('ALTER TABLE providers ADD COLUMN base_url_anthropic TEXT DEFAULT ""');
        console.log('[数据库迁移] providers 表添加 base_url_anthropic 列');
      }
      // 增量迁移：给 providers 表添加 owner_id 列（NULL = 系统 Provider，user_id = 个人 Provider）
      if (!colNames.includes('owner_id')) {
        _db.run('ALTER TABLE providers ADD COLUMN owner_id TEXT DEFAULT NULL');
        console.log('[数据库迁移] providers 表添加 owner_id 列');
      }
    }
  } catch (e) { }

  // 增量迁移：给 sessions 表添加 subtasks 列
  try {
    const cols = _db.exec("PRAGMA table_info(sessions)");
    if (cols.length > 0) {
      const colNames = cols[0].values.map((row: any[]) => row[1]);
      if (!colNames.includes('subtasks')) {
        _db.run('ALTER TABLE sessions ADD COLUMN subtasks TEXT DEFAULT "[]"');
        console.log('[数据库迁移] sessions 表添加 subtasks 列');
      }
      if (!colNames.includes('context_usage')) {
        _db.run('ALTER TABLE sessions ADD COLUMN context_usage TEXT DEFAULT NULL');
        console.log('[数据库迁移] sessions 表添加 context_usage 列');
      }
    }
  } catch (e) { }

  // 增量迁移：给 sessions 表添加 workflow_defs 和 workflows 列
  try {
    const cols = _db.exec("PRAGMA table_info(sessions)");
    if (cols.length > 0) {
      const colNames = cols[0].values.map((row: any[]) => row[1]);
      if (!colNames.includes('workflow_defs')) {
        _db.run('ALTER TABLE sessions ADD COLUMN workflow_defs TEXT DEFAULT "[]"');
        console.log('[数据库迁移] sessions 表添加 workflow_defs 列');
      }
      if (!colNames.includes('workflows')) {
        _db.run('ALTER TABLE sessions ADD COLUMN workflows TEXT DEFAULT "[]"');
        console.log('[数据库迁移] sessions 表添加 workflows 列');
      }
    }
  } catch (e) { }

  // 工作流模板表
  _db.run(`
    CREATE TABLE IF NOT EXISTS workflow_templates (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT DEFAULT '',
      steps TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL,
      usage_count INTEGER DEFAULT 0
    )
  `);

  // 工作流定时调度表
  _db.run(`
    CREATE TABLE IF NOT EXISTS workflow_schedules (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      workflow_def_id TEXT NOT NULL,
      scheduled_at INTEGER NOT NULL,
      status TEXT DEFAULT 'pending',
      created_at INTEGER NOT NULL
    )
  `);

  // 循环定时调度表
  _db.run(`
    CREATE TABLE IF NOT EXISTS loop_schedules (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      loop_def_id TEXT NOT NULL,
      scheduled_at INTEGER NOT NULL,
      recurrence TEXT,
      status TEXT DEFAULT 'pending',
      created_at INTEGER NOT NULL
    )
  `);

  // 循环运行表 - 独立存储循环运行数据，避免 sessions 表 JSON 字段过大
  _db.run(`
    CREATE TABLE IF NOT EXISTS loop_runs (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      def_id TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'idle',
      current_iteration INTEGER DEFAULT 0,
      max_iterations INTEGER DEFAULT 10,
      iterations TEXT DEFAULT '[]',
      started_at INTEGER,
      completed_at INTEGER,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    )
  `);
  _db.run(`CREATE INDEX IF NOT EXISTS idx_loop_runs_session_id ON loop_runs(session_id)`);
  _db.run(`CREATE INDEX IF NOT EXISTS idx_loop_runs_status ON loop_runs(status)`);

  // 增量迁移：给 sessions 表添加 loop_defs 和 loops 列
  try {
    const cols = _db.exec("PRAGMA table_info(sessions)");
    if (cols.length > 0) {
      const colNames = cols[0].values.map((row: any[]) => row[1]);
      if (!colNames.includes('loop_defs')) {
        _db.run('ALTER TABLE sessions ADD COLUMN loop_defs TEXT DEFAULT "[]"');
        console.log('[数据库迁移] sessions 表添加 loop_defs 列');
      }
      if (!colNames.includes('loops')) {
        _db.run('ALTER TABLE sessions ADD COLUMN loops TEXT DEFAULT "[]"');
        console.log('[数据库迁移] sessions 表添加 loops 列');
      }
    }
  } catch (e) { }

  // ========== Prompt 模板表 ==========
  _db.run(`
    CREATE TABLE IF NOT EXISTS prompt_templates (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT DEFAULT '',
      category TEXT NOT NULL DEFAULT 'general',
      content TEXT NOT NULL,
      is_builtin INTEGER DEFAULT 0,
      owner_id TEXT,
      created_at INTEGER,
      updated_at INTEGER,
      usage_count INTEGER DEFAULT 0
    )
  `);
  _db.run(`CREATE INDEX IF NOT EXISTS idx_prompt_templates_category ON prompt_templates(category)`);
  _db.run(`CREATE INDEX IF NOT EXISTS idx_prompt_templates_owner_id ON prompt_templates(owner_id)`);

  // ========== 设计规范表 ==========
  _db.run(`
    CREATE TABLE IF NOT EXISTS design_specs (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL DEFAULT 'Default Spec',
      owner_id TEXT,
      ui_library TEXT DEFAULT 'tailwind',
      design_style TEXT DEFAULT 'modern',
      primary_color TEXT DEFAULT '#6366f1',
      border_radius TEXT DEFAULT 'medium',
      font_family TEXT DEFAULT 'system',
      font_size TEXT DEFAULT 'medium',
      spacing TEXT DEFAULT 'normal',
      dark_mode INTEGER DEFAULT 1,
      animations INTEGER DEFAULT 1,
      custom_css TEXT DEFAULT '',
      created_at INTEGER,
      updated_at INTEGER
    )
  `);
  _db.run(`CREATE INDEX IF NOT EXISTS idx_design_specs_owner_id ON design_specs(owner_id)`);

  // 增量迁移：清理从 Claude Code 自动迁移的 claude-custom provider
  try {
    const ccResult = _db.exec("SELECT id FROM providers WHERE id = 'claude-custom'");
    if (ccResult.length > 0 && ccResult[0].values.length > 0) {
      _db.run("DELETE FROM models WHERE provider_id = 'claude-custom'");
      _db.run("DELETE FROM tool_sync WHERE provider_id = 'claude-custom'");
      _db.run("DELETE FROM providers WHERE id = 'claude-custom'");
      console.log('[数据库迁移] 已清理 claude-custom provider（模型仅从 OpenCode 配置读取）');
      saveToFile();
    }
  } catch (e) { }

  _db.run(`
    CREATE TABLE IF NOT EXISTS models (
      id TEXT NOT NULL,
      provider_id TEXT NOT NULL,
      name TEXT NOT NULL,
      context_limit INTEGER DEFAULT 0,
      output_limit INTEGER DEFAULT 0,
      input_modalities TEXT DEFAULT '["text"]',
      output_modalities TEXT DEFAULT '["text"]',
      PRIMARY KEY (id, provider_id),
      FOREIGN KEY (provider_id) REFERENCES providers(id) ON DELETE CASCADE
    )
  `);

  // 工具同步状态表
  _db.run(`
    CREATE TABLE IF NOT EXISTS tool_sync (
      tool TEXT PRIMARY KEY,
      provider_id TEXT,
      model_id TEXT,
      synced_at TEXT,
      config TEXT DEFAULT '{}'
    )
  `);

  // ========== 用户管理表迁移 ==========
  _db.run(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'user',
      home_dir TEXT NOT NULL,
      display_name TEXT,
      is_active INTEGER DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
  _db.run(`CREATE INDEX IF NOT EXISTS idx_users_username ON users(username)`);

  // 增量迁移：给 users 表添加 preferences 列
  try {
    const cols = _db.exec("PRAGMA table_info(users)");
    if (cols.length > 0) {
      const colNames = cols[0].values.map((row: any[]) => row[1]);
      if (!colNames.includes('preferences')) {
        _db.run('ALTER TABLE users ADD COLUMN preferences TEXT DEFAULT \'{}\'');
        console.log('[数据库迁移] users 表添加 preferences 列');
      }
    }
  } catch (e) { }

  // 默认管理员：数据库中没有任何用户时（如全新 clone），内置 admin/admin2026，保证可直接登录
  seedDefaultAdmin(_db);

  // 模型权限表：管理系统 Provider 分配给用户
  _db.run(`
    CREATE TABLE IF NOT EXISTS user_providers (
      user_id TEXT NOT NULL,
      provider_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (user_id, provider_id),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (provider_id) REFERENCES providers(id) ON DELETE CASCADE
    )
  `);
  _db.run(`CREATE INDEX IF NOT EXISTS idx_user_providers_provider_id ON user_providers(provider_id)`);

  // ========== 凭证管理表 ==========
  _db.run(`
    CREATE TABLE IF NOT EXISTS credentials (
      id TEXT PRIMARY KEY,
      host TEXT NOT NULL,
      type TEXT NOT NULL,
      username TEXT,
      secret TEXT,
      key_data TEXT,
      owner_id TEXT DEFAULT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
  _db.run(`CREATE INDEX IF NOT EXISTS idx_credentials_host ON credentials(host)`);
  _db.run(`CREATE INDEX IF NOT EXISTS idx_credentials_owner_id ON credentials(owner_id)`);

  // 管理员分配系统凭证给用户
  _db.run(`
    CREATE TABLE IF NOT EXISTS user_credentials (
      user_id TEXT NOT NULL,
      credential_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (user_id, credential_id),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (credential_id) REFERENCES credentials(id) ON DELETE CASCADE
    )
  `);
  _db.run(`CREATE INDEX IF NOT EXISTS idx_user_credentials_credential_id ON user_credentials(credential_id)`);

  // ========== Agent 类型权限表 ==========
  _db.run(`
    CREATE TABLE IF NOT EXISTS user_agent_types (
      user_id TEXT NOT NULL,
      agent_type TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (user_id, agent_type),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `);

  // 向后兼容：从 JSON 迁移旧凭证到 SQLite
  await migrateCredentialsFromJson();

  // 向后兼容：如果 user_credentials 为空且只有一个 admin，自动分配所有系统凭证给该 admin
  try {
    const adminResult = _db.exec("SELECT id FROM users WHERE role = 'admin' AND is_active = 1");
    const credResult = _db.exec("SELECT id FROM credentials WHERE owner_id IS NULL");
    if (adminResult.length > 0 && adminResult[0].values.length === 1 && credResult.length > 0 && credResult[0].values.length > 0) {
      const permResult = _db.exec("SELECT COUNT(*) FROM user_credentials");
      const permCount = permResult[0]?.values[0][0] as number;
      if (permCount === 0) {
        const adminId = adminResult[0].values[0][0] as string;
        const now = new Date().toISOString();
        for (const row of credResult[0].values) {
          const cid = row[0] as string;
          _db.run("INSERT OR IGNORE INTO user_credentials (user_id, credential_id, created_at) VALUES (?, ?, ?)", [adminId, cid, now]);
        }
        console.log(`[数据库迁移] 自动分配 ${credResult[0].values.length} 个系统凭证给管理员 ${adminId}`);
      }
    }
  } catch (e) { }

  // 向后兼容：如果 user_providers 为空且只有一个 admin，自动分配所有系统 Provider 给该 admin
  try {
    const adminResult = _db.exec("SELECT id FROM users WHERE role = 'admin' AND is_active = 1");
    const providerResult = _db.exec("SELECT id FROM providers WHERE owner_id IS NULL");
    if (adminResult.length > 0 && adminResult[0].values.length === 1 && providerResult.length > 0 && providerResult[0].values.length > 0) {
      const permResult = _db.exec("SELECT COUNT(*) FROM user_providers");
      const permCount = permResult[0]?.values[0][0] as number;
      if (permCount === 0) {
        const adminId = adminResult[0].values[0][0] as string;
        const now = new Date().toISOString();
        for (const row of providerResult[0].values) {
          const pid = row[0] as string;
          _db.run("INSERT OR IGNORE INTO user_providers (user_id, provider_id, created_at) VALUES (?, ?, ?)", [adminId, pid, now]);
        }
        console.log(`[数据库迁移] 自动分配 ${providerResult[0].values.length} 个系统 Provider 给管理员 ${adminId}`);
      }
    }
  } catch (e) { }

  // 向后兼容：如果 user_agent_types 为空且只有一个 admin，自动分配所有 agent 类型给该 admin
  try {
    const adminResult = _db.exec("SELECT id FROM users WHERE role = 'admin' AND is_active = 1");
    if (adminResult.length > 0 && adminResult[0].values.length === 1) {
      const permResult = _db.exec("SELECT COUNT(*) FROM user_agent_types");
      const permCount = permResult[0]?.values[0][0] as number;
      if (permCount === 0) {
        const adminId = adminResult[0].values[0][0] as string;
        const now = new Date().toISOString();
        const allAgentTypes = ['claude-code', 'opencode', 'codex', 'mimo'];
        for (const at of allAgentTypes) {
          _db.run("INSERT OR IGNORE INTO user_agent_types (user_id, agent_type, created_at) VALUES (?, ?, ?)", [adminId, at, now]);
        }
        console.log(`[数据库迁移] 自动分配所有 Agent 类型给管理员 ${adminId}`);
      }
    }
  } catch (e) { }

  try {
    const cols = _db.exec("PRAGMA table_info(projects)");
    if (cols.length > 0) {
      const colNames = cols[0].values.map((row: any[]) => row[1]);
      if (!colNames.includes('user_id')) {
        _db.run('ALTER TABLE projects ADD COLUMN user_id TEXT DEFAULT NULL');
        _db.run('CREATE INDEX IF NOT EXISTS idx_projects_user_id ON projects(user_id)');
        console.log('[数据库迁移] projects 表添加 user_id 列');
      }
    }
  } catch (e) { }

  try {
    const cols = _db.exec("PRAGMA table_info(sessions)");
    if (cols.length > 0) {
      const colNames = cols[0].values.map((row: any[]) => row[1]);
      if (!colNames.includes('user_id')) {
        _db.run('ALTER TABLE sessions ADD COLUMN user_id TEXT DEFAULT NULL');
        _db.run('CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id)');
        console.log('[数据库迁移] sessions 表添加 user_id 列');
      }
    }
  } catch (e) { }

  try {
    const cols = _db.exec("PRAGMA table_info(workflow_templates)");
    if (cols.length > 0) {
      const colNames = cols[0].values.map((row: any[]) => row[1]);
      if (!colNames.includes('user_id')) {
        _db.run('ALTER TABLE workflow_templates ADD COLUMN user_id TEXT DEFAULT NULL');
        _db.run('CREATE INDEX IF NOT EXISTS idx_workflow_templates_user_id ON workflow_templates(user_id)');
        console.log('[数据库迁移] workflow_templates 表添加 user_id 列');
      }
    }
  } catch (e) { }

  await migrateFromJson();
  await migrateProjectsFromJson();
  await migrateModelsFromConfigFiles();

  // 启动验证：检查关键表是否存在且可读
  try {
    const userCount = db.exec('SELECT COUNT(*) FROM users');
    const count = userCount.length > 0 ? userCount[0].values[0][0] : 0;
    console.log(`[数据库验证] 用户数: ${count}`);
    if ((count as number) === 0) {
      console.warn('[数据库警告] users 表为空，新用户将需要注册');
    }
  } catch (e) {
    console.error('[数据库错误] 无法读取 users 表:', e);
  }

  await initTokenStatsDb();

  // 每日备份 + 每小时清理（含启动时的首次备份）
  startDailyBackup();

  console.log('数据库初始化完成');
  return db;
}

/**
 * 以下三个函数是历史遗留的落盘入口，现均为无操作。
 *
 * 原先使用 sql.js 时，数据只存在于内存，必须由这些函数把整库 export() 到磁盘
 * （每次 18MB 重写，曾被高频调用到单次进程 6 万+ 次，是 WASM 故障的主要诱因）。
 * 改用 node:sqlite 后语句提交即写入文件，已经没有“导出”这一步，
 * 保留函数名只是为了不动全项目 80+ 处调用点。
 */
function saveToFile(): void {
  /* 无需操作：写入已随语句落盘 */
}

function saveTokenStats(): void {
  /* 无需操作：写入已随语句落盘 */
}

function saveTokenStatsToFile(): void {
  /* 无需操作：写入已随语句落盘 */
}

/** 兼容旧接口：见 saveToFile() 说明；force 参数已无意义 */
function flushToFile(_force = false): void {
  /* 无需操作：写入已随语句落盘 */
}

/** 进程退出前调用：关闭数据库连接，释放文件锁 */
function closeDatabases(): void {
  closeQuietly(tokenStatsDb);
  tokenStatsDb = null;
  closeQuietly(db);
  db = null;
}

// ==================== 自愈实现 ====================

function isRecoverableDbError(error: unknown): boolean {
  const message = String((error as any)?.message ?? error ?? '');
  return RECOVERABLE_DB_ERROR_PATTERNS.some((p) => message.includes(p));
}

type RecoverOutcome = 'recovered' | 'failed' | 'blocked';

/**
 * 重新打开数据库文件，尝试让连接恢复可用。
 * 原生 SQLite 下重开同一文件即可换掉失效的句柄；受冷却时间与熔断保护，避免反复重开。
 */
function recoverDb(reason: string): RecoverOutcome {
  if (!db) return 'blocked';
  const now = Date.now();
  if (now < circuitOpenUntil) return 'blocked';
  if (recovering) return 'blocked';
  if (now - lastRecoverAt < RECOVER_COOLDOWN_MS) return 'blocked';

  lastRecoverAt = now;
  recovering = true;
  let fresh: CompatDatabase | null = null;
  try {
    fresh = new CompatDatabase(dbPath);
    fresh.exec('SELECT COUNT(*) FROM users'); // 自检：确认能正常查询
    closeQuietly(db);
    db = fresh;
    fresh = null;
    // Token 统计库一并重开（失败不影响主库）
    try {
      tokenStatsDb = openTokenStatsDatabase();
    } catch (e) {
      console.error('[数据库自愈] Token统计库重新打开失败:', (e as Error).message);
    }
    consecutiveRecoverFails = 0;
    console.error(`[数据库自愈] 已重新打开数据库文件（原因: ${reason}）`);
    return 'recovered';
  } catch (error) {
    closeQuietly(fresh);
    consecutiveRecoverFails++;
    console.error(`[数据库自愈] 重新打开失败(${consecutiveRecoverFails}/${MAX_RECOVER_FAILS}):`, (error as Error).message);
    if (consecutiveRecoverFails >= MAX_RECOVER_FAILS) {
      circuitOpenUntil = Date.now() + CIRCUIT_OPEN_MS;
      console.error(`[数据库自愈] 连续失败 ${consecutiveRecoverFails} 次，熔断 ${CIRCUIT_OPEN_MS / 60000} 分钟，期间不再尝试`);
      console.error('[数据库自愈] 请检查 data/ 下的数据库文件，必要时从 backups/ 恢复');
    }
    return 'failed';
  } finally {
    recovering = false;
  }
}

/**
 * 给数据库对象套一层 Proxy：方法调用失败且属于文件级故障时，
 * 自动重开数据库并重试一次。这样全项目 300+ 处 db.exec/run/prepare 调用无需改动。
 */
function createDbProxy(getter: () => CompatDatabase | null): CompatDatabase {
  const RECOVERABLE_METHODS = ['exec', 'run', 'prepare', 'export'];
  return new Proxy({} as CompatDatabase, {
    get(_target, prop, _receiver) {
      const inst = getter();
      if (!inst) throw new Error('数据库未初始化，请先调用 initDb()');
      const value = (inst as any)[prop];
      if (typeof value !== 'function') return value;
      if (!RECOVERABLE_METHODS.includes(String(prop))) return value.bind(inst);
      return (...args: unknown[]) => {
        try {
          return value.apply(inst, args);
        } catch (error) {
          if (!isRecoverableDbError(error)) throw error;
          const message = (error as Error)?.message || String(error);
          if (recoverDb(message) !== 'recovered') throw error;
          const fresh = getter();
          if (!fresh) throw error;
          const retry = (fresh as any)[prop];
          return retry.apply(fresh, args);
        }
      };
    },
    set(_target, prop, value) {
      const inst = getter();
      if (!inst) throw new Error('数据库未初始化，请先调用 initDb()');
      (inst as any)[prop] = value;
      return true;
    },
    has(_target, prop) {
      const inst = getter();
      return inst ? prop in (inst as any) : false;
    },
  });
}

const dbProxy = createDbProxy(() => db);
const tokenStatsDbProxy = createDbProxy(() => tokenStatsDb);

async function migrateFromJson(): Promise<void> {
  const sessionsFile = path.join(dataDir, 'sessions.json');
  if (!fs.existsSync(sessionsFile)) {
    return;
  }

  const result = db!.exec('SELECT COUNT(*) as count FROM sessions');
  const count = result.length > 0 ? result[0].values[0][0] : 0;
  if ((count as number) > 0) {
    return;
  }

  const jsonData = JSON.parse(fs.readFileSync(sessionsFile, 'utf8'));
  if (!jsonData || jsonData.length === 0) {
    return;
  }

  const insertSession = db!.prepare(`
    INSERT INTO sessions (id, workdir, agent_type, agent_name, conversation_id, title, options, is_pinned, is_archived, tags, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertMessage = db!.prepare(`
    INSERT INTO messages (session_id, role, content, time)
    VALUES (?, ?, ?, ?)
  `);

  for (const s of jsonData) {
    const tags = s.tags ? JSON.stringify(s.tags) : '[]';
    const options = s.options ? JSON.stringify(s.options) : '{}';
    insertSession.run([
      s.id,
      s.workdir,
      s.agentType || 'claude-code',
      s.agentName || 'unknown',
      s.conversationId || null,
      s.title || null,
      options,
      s.isPinned ? 1 : 0,
      s.isArchived ? 1 : 0,
      tags,
      s.createdAt,
      s.updatedAt || s.createdAt
    ]);

    if (s.messages && s.messages.length > 0) {
      for (const msg of s.messages) {
        const content = typeof msg.content === 'object' ? JSON.stringify(msg.content) : msg.content;
        insertMessage.run([s.id, msg.role, content, msg.time]);
      }
    }
  }

  insertSession.free();
  insertMessage.free();

  console.log(`迁移 ${jsonData.length} 个会话到数据库`);
}

async function migrateProjectsFromJson(): Promise<void> {
  const projectsFile = path.join(dataDir, 'projects.json');
  if (!fs.existsSync(projectsFile)) {
    return;
  }

  const result = db!.exec('SELECT COUNT(*) as count FROM projects');
  const count = result.length > 0 ? result[0].values[0][0] : 0;
  if ((count as number) > 0) {
    return;
  }

  const jsonData = JSON.parse(fs.readFileSync(projectsFile, 'utf8'));
  if (!jsonData || !jsonData.projects || jsonData.projects.length === 0) {
    return;
  }

  const insertProject = db!.prepare(`
    INSERT INTO projects (id, name, workdir, agent_type, mode, model, effort, created_at, updated_at, last_session_id, last_used_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  for (const [, project] of Object.entries(jsonData.projects) as [string, any][]) {
    insertProject.run([
      project.id,
      project.name,
      project.workdir,
      project.agentType || 'claude-code',
      project.mode || 'auto',
      project.model || null,
      project.effort || 'medium',
      project.createdAt,
      project.updatedAt,
      project.lastSessionId || null,
      project.lastUsedAt
    ]);
  }

  insertProject.free();

  console.log(`迁移 ${jsonData.projects.length} 个项目到数据库`);
}

async function migrateCredentialsFromJson(): Promise<void> {
  const credsFile = path.join(dataDir, 'credentials.json');
  if (!fs.existsSync(credsFile)) return;

  const result = db!.exec('SELECT COUNT(*) as count FROM credentials');
  const count = result.length > 0 ? result[0].values[0][0] : 0;
  if ((count as number) > 0) return;

  try {
    const jsonData = JSON.parse(fs.readFileSync(credsFile, 'utf8'));
    if (!jsonData || Object.keys(jsonData).length === 0) return;

    const now = new Date().toISOString();
    const insertStmt = db!.prepare(
      'INSERT INTO credentials (id, host, type, username, secret, key_data, owner_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)'
    );

    let migrated = 0;
    for (const [key, cred] of Object.entries(jsonData) as [string, any][]) {
      const id = `cred_migrated_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
      insertStmt.run([
        id,
        cred.host || key,
        cred.type || 'token',
        cred.username || null,
        cred.secret || null,
        cred.keyData || null,
        now,
        now
      ]);
      migrated++;
    }
    insertStmt.free();
    console.log(`[凭证迁移] 从 JSON 导入 ${migrated} 个凭证到数据库`);
  } catch (e: any) {
    console.warn('[凭证迁移] 读取凭证 JSON 失败:', e.message);
  }
}

async function migrateModelsFromConfigFiles(): Promise<void> {
  const result = db!.exec('SELECT COUNT(*) as count FROM providers');
  const count = result.length > 0 ? result[0].values[0][0] : 0;
  if ((count as number) > 0) return;

  const now = new Date().toISOString();
  const homeDir = process.env.HOME || '/root';

  const opencodeConfigPath = path.join(homeDir, '.config', 'opencode', 'opencode.json');
  if (fs.existsSync(opencodeConfigPath)) {
    try {
      const config = JSON.parse(fs.readFileSync(opencodeConfigPath, 'utf-8'));
      const providers = config.provider || {};

      for (const [providerId, provider] of Object.entries(providers) as [string, any][]) {
        const insertProvider = db!.prepare(
          'INSERT INTO providers (id, name, npm_package, base_url, base_url_anthropic, api_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        );
        const baseURL = provider.options?.baseURL || '';
        const apiKey = provider.options?.apiKey || '';
        insertProvider.run([providerId, provider.name || providerId, provider.npm || '', baseURL, '', apiKey, now, now]);
        insertProvider.free();

        const models = provider.models || {};
        for (const [modelId, modelInfo] of Object.entries(models) as [string, any][]) {
          const insertModel = db!.prepare(
            'INSERT INTO models (id, provider_id, name, context_limit, output_limit, input_modalities, output_modalities) VALUES (?, ?, ?, ?, ?, ?, ?)'
          );
          const ctx = modelInfo.limit?.context || 0;
          const out = modelInfo.limit?.output || 0;
          const inMods = JSON.stringify(modelInfo.modalities?.input || ['text']);
          const outMods = JSON.stringify(modelInfo.modalities?.output || ['text']);
          insertModel.run([modelId, providerId, modelInfo.name || modelId, ctx, out, inMods, outMods]);
          insertModel.free();
        }

        const defaultModel: string = config.model || '';
        if (defaultModel.startsWith(providerId + '/')) {
          const insertSync = db!.prepare(
            'INSERT OR REPLACE INTO tool_sync (tool, provider_id, model_id, synced_at, config) VALUES (?, ?, ?, ?, ?)'
          );
          const modelId = defaultModel.slice(providerId.length + 1);
          insertSync.run(['opencode', providerId, modelId, now, '{}']);
          insertSync.free();
        }
      }
      console.log(`[模型迁移] 从 OpenCode 配置导入 ${Object.keys(providers).length} 个 provider`);
    } catch (e: any) {
      console.warn('[模型迁移] 读取 OpenCode 配置失败:', e.message);
    }
  }

  const claudeSettingsPath = path.join(homeDir, '.claude', 'settings.json');
  if (fs.existsSync(claudeSettingsPath)) {
    try {
      const settings = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf-8'));
      const env = settings.env || {};
      if (env.ANTHROPIC_BASE_URL) {
        const anthropicBaseURL: string = env.ANTHROPIC_BASE_URL;

        const existingResult = db!.exec('SELECT id, base_url, base_url_anthropic FROM providers');
        let matchedProvider: { id: string; baseUrl: string } | null = null;
        if (existingResult.length > 0) {
          for (const row of existingResult[0].values) {
            const [pid, bUrl, bUrlAnthropic] = row as [string, string, string];
            if (!bUrlAnthropic && bUrl && anthropicBaseURL.includes(new URL(bUrl).hostname)) {
              matchedProvider = { id: pid, baseUrl: bUrl };
              break;
            }
          }
        }

        if (matchedProvider) {
          const updateStmt = db!.prepare('UPDATE providers SET base_url_anthropic = ? WHERE id = ?');
          updateStmt.run([anthropicBaseURL, matchedProvider.id]);
          updateStmt.free();
        }

        if (matchedProvider) {
          const insertSync = db!.prepare(
            'INSERT OR REPLACE INTO tool_sync (tool, provider_id, model_id, synced_at, config) VALUES (?, ?, ?, ?, ?)'
          );
          const config: Record<string, string> = {};
          if (env.ANTHROPIC_MODEL) config.model = env.ANTHROPIC_MODEL;
          if (env.ANTHROPIC_DEFAULT_SONNET_MODEL) config.sonnetModel = env.ANTHROPIC_DEFAULT_SONNET_MODEL;
          if (env.ANTHROPIC_DEFAULT_OPUS_MODEL) config.opusModel = env.ANTHROPIC_DEFAULT_OPUS_MODEL;
          if (env.ANTHROPIC_DEFAULT_HAIKU_MODEL) config.haikuModel = env.ANTHROPIC_DEFAULT_HAIKU_MODEL;
          insertSync.run(['claude-code', matchedProvider.id, env.ANTHROPIC_MODEL || '', now, JSON.stringify(config)]);
          insertSync.free();
        }
      }
    } catch (e: any) {
      console.warn('[模型迁移] 读取 Claude 配置失败:', e.message);
    }
  }
}

/** 打开 Token 统计库并确保表结构存在（启动与自愈共用） */
function openTokenStatsDatabase(): CompatDatabase {
  const d = new CompatDatabase(tokenStatsDbPath);
  try {
    ensureTokenStatsSchema(d);
    return d;
  } catch (e) {
    closeQuietly(d);
    throw e;
  }
}

function ensureTokenStatsSchema(d: CompatDatabase): void {
  d.run(`
    CREATE TABLE IF NOT EXISTS token_stats (
      session_id TEXT PRIMARY KEY,
      total_input_tokens INTEGER DEFAULT 0,
      total_output_tokens INTEGER DEFAULT 0,
      total_cache_read_tokens INTEGER DEFAULT 0,
      total_cache_write_tokens INTEGER DEFAULT 0,
      total_cost REAL DEFAULT 0,
      message_count INTEGER DEFAULT 0,
      updated_at TEXT NOT NULL
    )
  `);

  d.run(`
    CREATE TABLE IF NOT EXISTS token_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      input_tokens INTEGER DEFAULT 0,
      output_tokens INTEGER DEFAULT 0,
      cost REAL DEFAULT 0,
      FOREIGN KEY (session_id) REFERENCES token_stats(session_id) ON DELETE CASCADE
    )
  `);

  d.run(`CREATE INDEX IF NOT EXISTS idx_token_history_session_id ON token_history(session_id)`);

  // 给 token_stats 和 token_history 表添加 user_id 列
  try {
    const tsCols = d.exec("PRAGMA table_info(token_stats)");
    if (tsCols.length > 0) {
      const tsColNames = tsCols[0].values.map((row: any[]) => row[1]);
      if (!tsColNames.includes('user_id')) {
        d.run('ALTER TABLE token_stats ADD COLUMN user_id TEXT DEFAULT NULL');
        d.run('CREATE INDEX IF NOT EXISTS idx_token_stats_user_id ON token_stats(user_id)');
        console.log('[数据库迁移] token_stats 表添加 user_id 列');
      }
    }
  } catch (e) { }

  try {
    const thCols = d.exec("PRAGMA table_info(token_history)");
    if (thCols.length > 0) {
      const thColNames = thCols[0].values.map((row: any[]) => row[1]);
      if (!thColNames.includes('user_id')) {
        d.run('ALTER TABLE token_history ADD COLUMN user_id TEXT DEFAULT NULL');
        d.run('CREATE INDEX IF NOT EXISTS idx_token_history_user_id ON token_history(user_id)');
        console.log('[数据库迁移] token_history 表添加 user_id 列');
      }
    }
  } catch (e) { }
}

async function initTokenStatsDb(): Promise<void> {
  tokenStatsDb = openTokenStatsDatabase();

  await migrateTokenStatsFromJson();

  // 清理 token_history 防止无限增长（每个 session 只保留最近 500 条）
  try {
    tokenStatsDb!.run(`
      DELETE FROM token_history WHERE id NOT IN (
        SELECT id FROM (
          SELECT id, ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY id DESC) as rn
          FROM token_history
        ) WHERE rn <= 500
      )
    `);
    console.log('[数据库维护] 清理 token_history 历史记录');
  } catch (e) { }

  console.log('Token统计数据库初始化完成');
}

async function migrateTokenStatsFromJson(): Promise<void> {
  const filePath = path.join(dataDir, 'token-stats.json');
  if (!fs.existsSync(filePath)) {
    return;
  }

  const result = tokenStatsDb!.exec('SELECT COUNT(*) as count FROM token_stats');
  const count = result.length > 0 ? result[0].values[0][0] : 0;
  if ((count as number) > 0) {
    return;
  }

  const jsonData = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (!jsonData || Object.keys(jsonData).length === 0) {
    return;
  }

  const insertStats = tokenStatsDb!.prepare(`
    INSERT INTO token_stats (session_id, total_input_tokens, total_output_tokens, total_cache_read_tokens, total_cache_write_tokens, total_cost, message_count, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertHistory = tokenStatsDb!.prepare(`
    INSERT INTO token_history (session_id, timestamp, input_tokens, output_tokens, cost)
    VALUES (?, ?, ?, ?, ?)
  `);

  for (const [sessionId, stats] of Object.entries(jsonData) as [string, any][]) {
    const updatedAt = stats.history && stats.history.length > 0
      ? stats.history[stats.history.length - 1].timestamp
      : new Date().toISOString();

    insertStats.run([
      sessionId,
      stats.totalInputTokens || 0,
      stats.totalOutputTokens || 0,
      stats.totalCacheReadTokens || 0,
      stats.totalCacheWriteTokens || 0,
      stats.totalCost || 0,
      stats.messageCount || 0,
      updatedAt
    ]);

    if (stats.history && stats.history.length > 0) {
      for (const h of stats.history) {
        insertHistory.run([sessionId, h.timestamp, h.inputTokens || 0, h.outputTokens || 0, h.cost || 0]);
      }
    }
  }

  insertStats.free();
  insertHistory.free();

  console.log(`迁移 ${Object.keys(jsonData).length} 个token统计到数据库`);
}

function startDailyBackup(): void {
  const backupDir = path.join(dataDir, 'backups');
  if (!fs.existsSync(backupDir)) {
    fs.mkdirSync(backupDir, { recursive: true });
  }

  const doBackup = (): void => {
    const date = new Date().toISOString().split('T')[0];

    // 备份主数据库
    if (db) {
      try {
        const backupPath = path.join(backupDir, `agent-hub-${date}.db`);
        const data = db.export();
        const buffer = Buffer.from(data);
        const tmpPath = backupPath + '.tmp';
        fs.writeFileSync(tmpPath, buffer);
        fs.renameSync(tmpPath, backupPath);
        console.log(`主数据库已备份到 ${backupPath}`);
      } catch (e) {
        console.error('主数据库备份失败:', e);
        if (isRecoverableDbError(e)) recoverDb((e as Error).message);
      }
    }

    // 备份 token 统计数据库
    if (tokenStatsDb) {
      try {
        const backupPath = path.join(backupDir, `token-stats-${date}.db`);
        const data = tokenStatsDb.export();
        const buffer = Buffer.from(data);
        const tmpPath = backupPath + '.tmp';
        fs.writeFileSync(tmpPath, buffer);
        fs.renameSync(tmpPath, backupPath);
        console.log(`Token统计已备份到 ${backupPath}`);
      } catch (e) {
        console.error('Token统计备份失败:', e);
        if (isRecoverableDbError(e)) recoverDb((e as Error).message);
      }
    }

    cleanupOldBackups(7);
  };

  const cleanupOldBackups = (daysToKeep: number): void => {
    const backupDir = path.join(dataDir, 'backups');
    if (!fs.existsSync(backupDir)) return;

    const cutoff = Date.now() - daysToKeep * 24 * 60 * 60 * 1000;
    const files = fs.readdirSync(backupDir);

    for (const file of files) {
      // 只清理本函数生成的 .db 备份，不动子目录（如手工备份）和其它文件
      if (!file.endsWith('.db')) continue;
      const filePath = path.join(backupDir, file);
      try {
        const stat = fs.statSync(filePath);
        if (stat.isFile() && stat.mtimeMs < cutoff) {
          fs.unlinkSync(filePath);
          console.log(`已删除过期备份: ${file}`);
        }
      } catch (e) {
        console.warn(`清理备份 ${file} 失败:`, (e as Error).message);
      }
    }
  };

  const now = new Date();
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(0, 0, 0, 0);

  const msUntilMidnight = tomorrow.getTime() - now.getTime();

  // 启动时先备份一次，避免要等到午夜才存在可恢复的备份
  try {
    doBackup();
  } catch (e) {
    console.error('启动备份失败:', e);
  }

  setTimeout(() => {
    doBackup();
    setInterval(doBackup, 24 * 60 * 60 * 1000);
  }, msUntilMidnight);

  // 每小时清理 token_history 防止无限增长
  setInterval(() => {
    try {
      if (tokenStatsDb) {
        tokenStatsDb.run(`
          DELETE FROM token_history WHERE id NOT IN (
            SELECT id FROM (
              SELECT id, ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY id DESC) as rn
              FROM token_history
            ) WHERE rn <= 500
          )
        `);
        saveTokenStatsToFile();
      }
    } catch (e) { }
  }, 60 * 60 * 1000);
}

function getDb(): CompatDatabase {
  if (!db) {
    throw new Error('数据库未初始化，请先调用 initDb()');
  }
  return dbProxy;
}

function getTokenStatsDb(): CompatDatabase {
  if (!tokenStatsDb) {
    throw new Error('Token统计数据库未初始化');
  }
  return tokenStatsDbProxy;
}

const JWT_SECRET_PATH = path.join(dataDir, 'jwt-secret.json');

function getJwtSecret(): string {
  if (fs.existsSync(JWT_SECRET_PATH)) {
    const data = JSON.parse(fs.readFileSync(JWT_SECRET_PATH, 'utf8'));
    return data.secret;
  }
  const secret = crypto.randomBytes(64).toString('hex');
  fs.writeFileSync(JWT_SECRET_PATH, JSON.stringify({ secret }, null, 2));
  console.log('[JWT] 已生成新的 JWT 签名密钥');
  return secret;
}

export { initDb, getDb, saveToFile, flushToFile, saveTokenStatsToFile, getTokenStatsDb, saveTokenStats, getJwtSecret, closeDatabases };
