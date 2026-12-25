import { test } from 'node:test'
import assert from 'node:assert'
import BetterSqlite3 from 'better-sqlite3'
import { createDatabase, durableObjectDatabase, Schema } from '../index'

const tablesOf = (open: BetterSqlite3.Database) =>
  open.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all()

const userSchema = () => new Schema<{ name: string; age: number }>({ name: String, age: Number })

test('SQLite storage in an open database', async t => {
  await t.test('keeps every model in it and never closes it', async () => {
    const open = new BetterSqlite3(':memory:')
    const db = createDatabase({ storage: 'sqlite', sqlite: { database: open } })
    const User = db.model('User', userSchema())
    const Admin = db.model('Admin', userSchema())
    await User.create({ name: 'Alice', age: 25 })
    await Admin.create({ name: 'Bob', age: 40 })
    await db.disconnect()

    const again = createDatabase({ storage: 'sqlite', sqlite: { database: open } })
    assert.strictEqual(
      (await again.model('User', userSchema()).findOne({ age: 25 }))?.name,
      'Alice'
    )
    assert.strictEqual((await again.model('Admin', userSchema()).findOne({ age: 40 }))?.name, 'Bob')
    open.close()
  })

  await t.test('dropDatabase drops the tables of its models only', async () => {
    const open = new BetterSqlite3(':memory:')
    open.exec('CREATE TABLE theirs (id INTEGER)')
    const db = createDatabase({ storage: 'sqlite', sqlite: { database: open } })
    await db.model('User', userSchema()).create({ name: 'Alice', age: 25 })
    await db.model('Admin', userSchema()).create({ name: 'Bob', age: 40 })
    await db.dropDatabase()

    assert.deepStrictEqual(tablesOf(open), ['theirs', '_schema'])
    open.close()
  })

  await t.test('dropDatabase removes the schema records of its models only', async () => {
    const open = new BetterSqlite3(':memory:')
    const db = createDatabase({ storage: 'sqlite', sqlite: { database: open } })
    const other = createDatabase({ storage: 'sqlite', sqlite: { database: open } })
    await db.model('User', userSchema()).create({ name: 'Alice', age: 25 })
    await other.model('Admin', userSchema()).create({ name: 'Bob', age: 40 })
    open.exec("UPDATE _schema SET createdAt = '2000-01-01T00:00:00.000Z'")
    await db.dropDatabase()
    await db.model('User', userSchema()).create({ name: 'Carol', age: 33 })

    // The recreated User has a new date, only Admin keeps the old one
    assert.deepStrictEqual(
      open.prepare("SELECT modelName FROM _schema WHERE createdAt LIKE '2000%'").pluck().all(),
      ['Admin']
    )
    open.close()
  })
})

test("SQLite storage in a Durable Object's database", async () => {
  // A stand-in for ctx.storage that runs its calls on a better-sqlite3 database
  const open = new BetterSqlite3(':memory:')
  const storage = {
    sql: {
      exec(query: string, ...params: unknown[]) {
        const statement = open.prepare(query)
        const rows = statement.reader ? statement.all(...params) : []
        if (!statement.reader) statement.run(...params)
        return { toArray: () => rows }
      }
    },
    transactionSync: <T>(run: () => T): T => open.transaction(run)()
  }
  const db = createDatabase({
    storage: 'sqlite',
    sqlite: { database: durableObjectDatabase(storage) }
  })
  const User = db.model('User', userSchema())

  await User.create({ name: 'Alice', age: 25 })
  await User.insertMany([
    { name: 'Bob', age: 40 },
    { name: 'Carol', age: 33 }
  ])
  const byAge = await User.find({ age: { $gt: 30 } }, { sort: { age: -1 } })
  assert.deepStrictEqual(
    byAge.map(user => user.name),
    ['Bob', 'Carol']
  )
  assert.strictEqual(
    (await User.updateMany({ age: { $gt: 30 } }, { $set: { age: 50 } })).modifiedCount,
    2
  )
  assert.strictEqual((await User.deleteMany({ age: 50 })).deletedCount, 2)
  assert.strictEqual(await User.countDocuments(), 1)
  await assert.rejects(async () => await User.find({ name: { $regex: /^A/ } }), /no such function/)
  open.close()
})
