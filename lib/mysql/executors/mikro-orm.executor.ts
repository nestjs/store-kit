import type { SqlExecuteResult, SqlTransactionOptions } from '../../interfaces/sql-executor.interface.js';
import { notATransaction } from '../../sql/not-a-transaction.js';
import { describeValue, hasMethod, isolationSql } from '../../utils/executor.util.js';
import type { SqlExecutor, SqlTransaction } from '../interfaces/mysql-executor.interface.js';
import { isKysely, kyselyTransaction, otherDatabase, type KyselyMySqlLike } from './kysely.executor.js';

/** The part of a MikroORM v7 `EntityManager` (of `@mikro-orm/mysql` or `@mikro-orm/mariadb`) the executor uses. */
export interface MikroOrmMySqlEntityManagerLike {
  /** Whether this is the global `EntityManager`, which resolves MikroORM's context rather than holding a transaction. */
  readonly global: boolean;
  getConnection(type?: 'read' | 'write'): {
    ensureConnection(): Promise<void>;
    getClient(): KyselyMySqlLike;
  };
  getPlatform(): object;
  getTransactionContext(): unknown;
  fork(): MikroOrmMySqlEntityManagerLike;
  transactional<T>(work: (em: any) => Promise<T>, options?: { propagation?: any; isolationLevel?: any }): Promise<T>;
}

/** The part of a `MikroORM` instance the executor uses. */
export interface MikroOrmMySqlLike {
  readonly em: MikroOrmMySqlEntityManagerLike;
}

/**
 * A `SqlExecutor` on MikroORM v7 for MySQL (`@mikro-orm/mysql`, or `@mikro-orm/mariadb` on MariaDB): the `MikroORM`
 * instance, or its global `EntityManager`. The transaction object is the `EntityManager` that `em.transactional()`
 * hands its callback (or one after `em.begin()`): pass it explicitly, as `{ transaction: em }`.
 *
 * ```ts
 * const executor = fromMikroOrm(orm); // a first-party store's `executor` option
 *
 * await orm.em.transactional(async (em) => {
 *   em.persist(order);
 *   // What a store does with the { transaction: em } you pass it: its writes commit or roll back with yours
 *   await executor.wrapTransaction(em).execute('INSERT INTO audit (order_id) VALUES (?)', [order.id]);
 * });
 * ```
 *
 * A store's statements run through MikroORM's Kysely client on the write connection, without its plugins, with their
 * parameters bound (not formatted into the SQL as `em.execute()` does). A store's own transactions never join the
 * one MikroORM's context holds: `em.transactional()` would make them a savepoint of the application's transaction
 * (MikroORM's default propagation), and a deadlock there can only be retried by the transaction's owner. So they run
 * on a fork with `REQUIRES_NEW`, on a connection of their own, at the isolation level they ask for (`SET TRANSACTION
 * ISOLATION LEVEL` before `BEGIN`, for that transaction alone).
 *
 * MikroORM's mysql2 pool keeps mysql2's default client flags, `FOUND_ROWS` among them: a store's `execute()` counts
 * the rows an UPDATE matched. Don't turn it off in `driverOptions`.
 */
export function fromMikroOrm(orm: MikroOrmMySqlLike | MikroOrmMySqlEntityManagerLike): SqlExecutor {
  const em = isMikroOrm(orm) ? orm.em : orm;
  if (!isEntityManager(em)) {
    throw new TypeError(`fromMikroOrm() takes a MikroORM instance (or its EntityManager), got ${describeValue(orm)}.`);
  }
  if (!em.global && em.getTransactionContext() !== undefined) {
    throw new TypeError(
      "fromMikroOrm() takes the MikroORM instance (or its EntityManager), not a transaction's EntityManager: pass that to a store method that takes your transaction ({ transaction: em }).",
    );
  }

  const database = otherPlatform(em);
  if (database) {
    throw new TypeError(`fromMikroOrm() takes a MikroORM instance of @mikro-orm/mysql or @mikro-orm/mariadb, not a ${database} one.`);
  }
  return new MikroOrmExecutor(em);
}

class MikroOrmExecutor implements SqlExecutor {
  readonly dialect = 'mysql';

  constructor(private readonly em: MikroOrmMySqlEntityManagerLike) {}

  async query<R extends object>(text: string, params?: readonly unknown[]): Promise<R[]> {
    return kyselyTransaction(await client(this.em)).query<R>(text, params);
  }

  async execute(text: string, params?: readonly unknown[]): Promise<SqlExecuteResult> {
    return kyselyTransaction(await client(this.em)).execute(text, params);
  }

  async transaction<T>(work: (transaction: SqlTransaction) => Promise<T>, options: SqlTransactionOptions = {}): Promise<T> {
    if (options.isolationLevel) {
      isolationSql(options.isolationLevel);
    }
    // MikroORM's TransactionPropagation.REQUIRES_NEW and IsolationLevel values, by value: the kit imports no ORM.
    return this.em.fork().transactional((em: MikroOrmMySqlEntityManagerLike) => work(mikroOrmTransaction(em)), {
      propagation: 'requires_new',
      ...(options.isolationLevel ? { isolationLevel: options.isolationLevel } : {}),
    });
  }

  wrapTransaction(transaction: unknown): SqlTransaction {
    if (!isEntityManager(transaction)) {
      throw notATransaction(
        isMikroOrm(transaction)
          ? 'Pass the EntityManager your em.transactional() callback receives, not the MikroORM instance: it runs each statement outside your transaction.'
          : `Pass the EntityManager your MikroORM em.transactional() callback receives, got ${describeValue(transaction)}.`,
      );
    }
    if (transaction.global) {
      throw notATransaction(
        "Pass the EntityManager your em.transactional() callback receives, not the global one: it resolves MikroORM's context, so whether the store's statements joined your transaction would depend on where they run.",
      );
    }

    const trx = transaction.getTransactionContext();
    if (!isKysely(trx) || !trx.isTransaction) {
      throw notATransaction("The EntityManager isn't in a transaction: pass the one your em.transactional() callback receives, or one after em.begin().");
    }

    const database = otherDatabase(trx);
    if (database) {
      throw notATransaction(
        `Pass the EntityManager of a MikroORM instance of @mikro-orm/mysql or @mikro-orm/mariadb, not a ${database} one: the store's statements run on MySQL.`,
      );
    }
    return mikroOrmTransaction(transaction);
  }
}

/** The statements of the transaction `em` holds, through its Kysely transaction; `native` is `em` itself. */
function mikroOrmTransaction(em: MikroOrmMySqlEntityManagerLike): SqlTransaction {
  const { query, execute } = kyselyTransaction(em.getTransactionContext() as KyselyMySqlLike);
  return { query, execute, native: em };
}

/**
 * MikroORM's Kysely client on the write connection, connected first: `MikroORM.init()` may leave the connection to the
 * first statement (MySQL's driver does), and the client is created on connect.
 */
async function client(em: MikroOrmMySqlEntityManagerLike): Promise<KyselyMySqlLike> {
  const connection = em.getConnection('write');
  await connection.ensureConnection();
  return connection.getClient();
}

/** MikroORM's platforms of other databases, by class name: a platform of a known one is refused. */
const OTHER_PLATFORMS = new Map([
  ['BasePostgreSqlPlatform', 'PostgreSQL'],
  ['SqlitePlatform', 'SQLite'],
  ['MsSqlPlatform', 'SQL Server'],
  ['MongoPlatform', 'MongoDB'],
  ['OraclePlatform', 'Oracle'],
]);

/**
 * The database the MikroORM instance's platform is known to be for, if it isn't MySQL: by class name up the
 * chain, as the connection's Kysely client may not exist before it connects. A platform of another kind, or names a
 * minifier rewrote, are never refused; `wrapTransaction()` still checks the transaction's Kysely adapter.
 */
function otherPlatform(em: MikroOrmMySqlEntityManagerLike): string | undefined {
  for (let type = em.getPlatform()?.constructor; typeof type === 'function'; type = Object.getPrototypeOf(type)) {
    const database = OTHER_PLATFORMS.get(type.name);
    if (database) {
      return database;
    }
  }
  return undefined;
}

function isEntityManager(value: unknown): value is MikroOrmMySqlEntityManagerLike {
  return (
    hasMethod(value, 'getConnection') &&
    hasMethod(value, 'getTransactionContext') &&
    hasMethod(value, 'transactional') &&
    hasMethod(value, 'fork') &&
    hasMethod(value, 'getPlatform') &&
    typeof (value as { global?: unknown }).global === 'boolean'
  );
}

function isMikroOrm(value: unknown): value is MikroOrmMySqlLike {
  return typeof value === 'object' && value !== null && !isEntityManager(value) && isEntityManager((value as { em?: unknown }).em);
}
