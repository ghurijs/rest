import { ImproperlyConfigured, include, path } from '@ghuri/core'
import { CASCADE, CompositePrimaryKey, ForeignKey, IntegerField, type Manager, Model } from '@ghuri/orm'
import { describe, expect, it } from 'vitest'
import { HyperlinkedModelSerializer, ModelSerializer, ModelViewSet, SimpleRouter } from '../src/index'
import { backends, useApi } from './helpers'
import { allModels, Member, Tag } from './models'

/** Composite primary key (member, tag): Django's CompositePrimaryKey. */
class Subscription extends Model({
  pk: new CompositePrimaryKey('member', 'tag'),
  member: new ForeignKey(() => Member, { onDelete: CASCADE, relatedName: 'subscriptions' }),
  tag: new ForeignKey(() => Tag, { onDelete: CASCADE, relatedName: 'subscriptions' }),
  level: new IntegerField({ default: 1 }),
}) {
  declare static objects: Manager<Subscription>
  static Meta = { appLabel: 'blog' }
}

class SubscriptionSerializer extends ModelSerializer<Subscription> {
  static Meta = { model: Subscription, fields: '__all__' }
}
class SubscriptionPkSerializer extends ModelSerializer<Subscription> {
  static Meta = { model: Subscription, fields: ['pk', 'level'] }
}
class SubscriptionLinkSerializer extends HyperlinkedModelSerializer<Subscription> {
  static Meta = { model: Subscription, fields: ['url', 'level'] }
}

class SubscriptionViewSet extends ModelViewSet {
  queryset = Subscription.objects.all()
  serializerClass = SubscriptionSerializer
}

const router = new SimpleRouter()
router.register('subscriptions', SubscriptionViewSet)
const urls = [path('api/', include(router.urls))]

describe.each(backends)('composite primary keys (%s)', (backend) => {
  const api = useApi(() => ({ urls, backend, models: [...allModels, Subscription] }))

  async function seed() {
    const alice = await Member.objects.create({ username: 'alice' })
    const js = await Tag.objects.create({ name: 'js' })
    const sub = await Subscription.objects.create({ member: alice, tag: js, level: 3 })
    return { alice, js, sub }
  }

  it("ModelSerializer leaves the composite pk out of '__all__'", async () => {
    const { alice, js, sub } = await seed()
    const s = new SubscriptionSerializer({ instance: sub })
    expect(Object.keys(s.fields)).toEqual(['level', 'member', 'tag'])
    expect(await s.getData()).toEqual({ member: alice.id, tag: js.id, level: 3 })
    const ts = await Tag.objects.create({ name: 'ts' })
    const create = new SubscriptionSerializer({ data: { member: alice.id, tag: ts.id, level: 2 } })
    expect(await create.isValid()).toBe(true)
    const saved = (await create.save()) as Subscription
    expect(saved.pk).toEqual([alice.id, ts.id])
  })

  it("an explicit 'pk' is a read-only list", async () => {
    const { alice, js, sub } = await seed()
    expect(await new SubscriptionPkSerializer({ instance: sub }).getData()).toEqual({
      pk: [alice.id, js.id],
      level: 3,
    })
  })

  it('list routes work; pk detail routes and pk hyperlinks fail clearly', async () => {
    await seed()
    const res = await api.client.get('/api/subscriptions/')
    expect(res.status).toBe(200)
    expect(res.data).toHaveLength(1)
    const view = new SubscriptionViewSet() as any
    view.kwargs = { pk: '1' }
    view.request = {}
    await expect(view.getObject()).rejects.toThrow(ImproperlyConfigured)
    await expect(view.getObject()).rejects.toThrow(
      'has a composite primary key, which has no single URL value',
    )
    const sub = (await Subscription.objects.first())!
    const link = new SubscriptionLinkSerializer({ instance: sub, context: { request: null } })
    await expect(link.getData()).rejects.toThrow(ImproperlyConfigured)
  })
})
