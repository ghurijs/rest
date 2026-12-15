// 64-bit integers beyond Number.MAX_SAFE_INTEGER (ORM fields in mode 'bigint' / 'string') and unbounded decimals
// through ModelSerializer and a ModelViewSet: exact decimal strings out, exact strings in, routes by a bigint pk.
import { include, path } from '@ghuri/core'
import {
  BigAutoField,
  BigIntegerField,
  CASCADE,
  DecimalField,
  ForeignKey,
  type Manager,
  ManyToManyField,
  Model,
} from '@ghuri/orm'
import { describe, expect, it } from 'vitest'
import {
  BigIntegerField as BigIntegerSerializerField,
  ModelSerializer,
  ModelViewSet,
  SimpleRouter,
} from '../src/index'
import { backends, useApi } from './helpers'
import { allModels } from './models'

const BIG = 9_007_199_254_740_993n
const INT64_MAX = 9_223_372_036_854_775_807n

class Account extends Model({
  id: new BigAutoField({ mode: 'bigint' }),
  balance: new BigIntegerField({ mode: 'bigint', default: 0 }),
  ref: new BigIntegerField({ mode: 'string', null: true, blank: true }),
  small: new BigIntegerField({ default: 0 }),
  total: new DecimalField({ maxDigits: null, decimalPlaces: null, default: '0' }),
}) {
  declare static objects: Manager<Account>
  static Meta = { appLabel: 'blog' }
}

/** Relations to a bigint primary key (review finding 3). */
class Txn extends Model({
  acct: new ForeignKey(() => Account, { onDelete: CASCADE, relatedName: 'txns' }),
  watchers: new ManyToManyField(() => Account, { relatedName: 'watched', blank: true }),
}) {
  declare static objects: Manager<Txn>
  static Meta = { appLabel: 'blog' }
}
class TxnSerializer extends ModelSerializer<Txn> {
  static Meta = { model: Txn, fields: ['id', 'acct', 'watchers'] }
}

class AccountSerializer extends ModelSerializer<Account> {
  static Meta = { model: Account, fields: '__all__', fullClean: true }
}
class AccountViewSet extends ModelViewSet {
  queryset = Account.objects.all()
  serializerClass = AccountSerializer
}
const router = new SimpleRouter()
router.register('accounts', AccountViewSet)
const urls = [path('api/', include(router.urls))]

describe.each(backends)('64-bit integers and unbounded decimals (%s)', (backend) => {
  const api = useApi(() => ({ urls, backend, models: [...allModels, Account, Txn] }))

  it('maps bigint / string mode fields to exact string fields', () => {
    const s = new AccountSerializer()
    expect(s.fields.id).toBeInstanceOf(BigIntegerSerializerField)
    expect(s.fields.balance).toBeInstanceOf(BigIntegerSerializerField)
    expect(s.fields.ref).toBeInstanceOf(BigIntegerSerializerField)
    expect(s.fields.small.constructor.name).toBe('IntegerField')
  })

  it('writes exact strings and reads them back through the API', async () => {
    const acc = await Account.objects.create({
      id: BIG,
      balance: INT64_MAX,
      ref: '-9223372036854775808',
      total: '12.5',
    })
    const res = await api.client.get(`/api/accounts/${BIG}/`)
    expect(res.status).toBe(200)
    expect(res.data).toEqual({
      id: '9007199254740993',
      balance: '9223372036854775807',
      ref: '-9223372036854775808',
      small: 0,
      total: '12.5',
    })
    // JSON on the wire keeps every digit.
    expect(JSON.parse(await res.text()).balance).toBe('9223372036854775807')

    const created = await api.client.post('/api/accounts/', {
      balance: '9007199254740995',
      ref: 42,
      total: '0.1',
    })
    expect(created.status).toBe(201)
    expect(created.data.balance).toBe('9007199254740995')
    expect(created.data.ref).toBe('42')
    const stored = await Account.objects.get({ pk: BigInt(created.data.id) })
    expect(stored.balance).toBe(9_007_199_254_740_995n)

    const patched = await api.client.patch(`/api/accounts/${acc.pk}/`, { balance: '-5' })
    expect(patched.status).toBe(200)
    expect((await Account.objects.get({ pk: BIG })).balance).toBe(-5n)
  })

  it('rejects invalid and out-of-range values with field errors', async () => {
    const tooBig = await api.client.post('/api/accounts/', { balance: '9223372036854775808' })
    expect(tooBig.status).toBe(400)
    expect(tooBig.data.balance[0]).toContain('less than or equal to 9223372036854775807')
    const bad = await api.client.post('/api/accounts/', { balance: '1.5' })
    expect(bad.status).toBe(400)
    expect(bad.data.balance[0]).toBe('A valid integer is required.')
    const unsafe = await api.client.post('/api/accounts/', { small: '9007199254740993' })
    expect(unsafe.status).toBe(400)
  })

  it('writes and reads foreign keys and many-to-many keys to a bigint pk exactly (review 3)', async () => {
    const acct = await Account.objects.create({ id: BIG })
    const other = await Account.objects.create({ id: BIG + 2n })
    const txn = await Txn.objects.create({ acct })
    await txn.watchers.add(acct, other)
    const out = await new TxnSerializer({ instance: txn }).getData()
    expect(out).toEqual({
      id: txn.pk,
      acct: '9007199254740993',
      watchers: ['9007199254740993', '9007199254740995'],
    })
    expect(new TxnSerializer().fields.acct.fieldSchema()).toMatchObject({ type: 'string', format: 'int64' })

    const s = new TxnSerializer({ data: { acct: '9007199254740995', watchers: ['9007199254740993'] } })
    expect(await s.isValid()).toBe(true)
    const saved = (await s.save()) as Txn
    expect(saved.acctId).toBe(BIG + 2n)
    expect((await saved.watchers.all().fetch()).map((a) => a.pk)).toEqual([BIG])
    const missing = new TxnSerializer({ data: { acct: '9007199254740994', watchers: [] } })
    expect(await missing.isValid()).toBe(false)
  })
})
