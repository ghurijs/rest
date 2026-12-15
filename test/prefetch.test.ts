// With REST_FRAMEWORK.AUTO_PREFETCH_RELATED (off by default), a list serializer loads the relations its child reads
// for the whole list: one query per relation instead of one per item, with the same output.
import { include, path, tryGetContext } from '@ghuri/core'
import { captureQueries, Prefetch } from '@ghuri/orm'
import { describe, expect, it } from 'vitest'
import {
  CharField,
  ListSerializer,
  ModelSerializer,
  ModelViewSet,
  relationLookups,
  SerializerMethodField,
  SimpleRouter,
  SlugRelatedField,
} from '../src/index'
import { backends, useApi } from './helpers'
import { Comment, Member, Post, Tag } from './models'

class MemberSerializer extends ModelSerializer<Member> {
  static Meta = { model: Member, fields: ['id', 'username'] }
}
class TagSerializer extends ModelSerializer<Tag> {
  static Meta = { model: Tag, fields: ['id', 'name'] }
}
class CommentSerializer extends ModelSerializer<Comment> {
  static Meta = { model: Comment, fields: ['id', 'text'] }
}
class PostSerializer extends ModelSerializer<Post> {
  author = new MemberSerializer({ readOnly: true })
  authorName = new CharField({ source: 'author.username', readOnly: true })
  tags = new TagSerializer({ many: true, readOnly: true })
  tagNames = new SlugRelatedField({ source: 'tags', many: true, readOnly: true, slugField: 'name' })
  comments = new CommentSerializer({ many: true, readOnly: true })
  shout = new SerializerMethodField()
  static Meta = {
    model: Post,
    fields: ['id', 'title', 'author', 'authorName', 'editor', 'tags', 'tagNames', 'comments', 'shout'],
  }
  getShout(post: Post): string {
    return post.title.toUpperCase()
  }
}
class MemberPostsSerializer extends ModelSerializer<Member> {
  posts = new PostSerializer({ many: true, readOnly: true })
  static Meta = { model: Member, fields: ['id', 'username', 'posts'] }
}

class PostViewSet extends ModelViewSet {
  queryset = Post.objects.all()
  serializerClass = PostSerializer
}
class JoinedPostViewSet extends ModelViewSet {
  queryset = Post.objects
    .selectRelated('author')
    .prefetchRelated(new Prefetch('comments', { queryset: Comment.objects.filter({ rank__gte: 2 }) }))
  serializerClass = PostSerializer
}
class MemberViewSet extends ModelViewSet {
  queryset = Member.objects.all()
  serializerClass = MemberPostsSerializer
}
const router = new SimpleRouter()
router.register('posts', PostViewSet)
router.register('joined', JoinedPostViewSet, { basename: 'joined' })
router.register('members', MemberViewSet)
const urls = [path('api/', include(router.urls))]

async function seed(n: number) {
  const tags = [await Tag.objects.create({ name: 'js' }), await Tag.objects.create({ name: 'ts' })]
  const members: Member[] = []
  for (let i = 0; i < 3; i++) members.push(await Member.objects.create({ username: `m${i}` }))
  for (let i = 0; i < n; i++) {
    const post = await Post.objects.create({
      title: `Post ${i}`,
      slug: `post-${i}`,
      author: members[i % 3],
      editor: members[(i + 1) % 3],
    })
    await post.tags.set(i % 2 ? tags : [tags[0]])
    await Comment.objects.create({ post, rank: 1, text: `first on ${i}` })
    await Comment.objects.create({ post, rank: 2, text: `second on ${i}` })
  }
  return members
}

describe('relationLookups', () => {
  it('lists the relations a serializer reads, through nested serializers and dotted sources', () => {
    expect(relationLookups(new PostSerializer(), Post)).toEqual(['author', 'tags', 'comments'])
    expect(relationLookups(new MemberPostsSerializer(), Member)).toEqual([
      'posts',
      'posts__author',
      'posts__tags',
      'posts__comments',
    ])
    // A primary-key field of a foreign key reads authorId: nothing to load.
    class Flat extends ModelSerializer<Post> {
      static Meta = { model: Post, fields: ['id', 'author', 'editor'] }
    }
    expect(relationLookups(new Flat(), Post)).toEqual([])
  })
})

describe.each(backends)('automatic relation loading (%s)', (backend) => {
  const api = useApi(() => ({ urls, backend, rest: { AUTO_PREFETCH_RELATED: true } }))

  it('lists nested relations with one query per relation, and the same output as without', async () => {
    await seed(9)
    const [res, queries] = await captureQueries(() => api.client.get('/api/posts/'))
    expect(res.status).toBe(200)
    const data = res.data as any[]
    expect(data.length).toBe(9)
    expect(data[1]).toEqual({
      id: data[1].id,
      title: 'Post 1',
      author: { id: data[1].author.id, username: 'm1' },
      authorName: 'm1',
      editor: data[2].author.id,
      tags: [
        { id: data[1].tags[0].id, name: 'js' },
        { id: data[1].tags[1].id, name: 'ts' },
      ],
      tagNames: ['js', 'ts'],
      comments: [
        { id: data[1].comments[0].id, text: 'first on 1' },
        { id: data[1].comments[1].id, text: 'second on 1' },
      ],
      shout: 'POST 1',
    })
    // posts, authors, tag links + tags, comments
    expect(queries.length).toBe(5)

    // Off by default (REST_FRAMEWORK without the key): the same JSON, one query per relation per post (author, tags
    // twice, comments).
    const ctx = tryGetContext()!
    const before = ctx.settings.REST_FRAMEWORK
    ctx.settings.REST_FRAMEWORK = {}
    try {
      const posts = await Post.objects.all()
      const [plain, naive] = await captureQueries(() =>
        new PostSerializer({ instance: posts as any, many: true }).getData(),
      )
      expect(JSON.parse(JSON.stringify(plain))).toEqual(data)
      expect(naive.length).toBe(9 * 4)
    } finally {
      ctx.settings.REST_FRAMEWORK = before
    }
  })

  it('keeps what the queryset loaded itself (selectRelated, a filtered Prefetch)', async () => {
    await seed(6)
    const [res, queries] = await captureQueries(() => api.client.get('/api/joined/'))
    expect(res.status).toBe(200)
    const data = res.data as any[]
    expect(data.every((p) => p.comments.length === 1 && p.comments[0].text.startsWith('second'))).toBe(true)
    // posts + author (joined), comments (the view's Prefetch), tag links + tags
    expect(queries.length).toBe(4)
  })

  it('loads relations of lists nested in a detail view', async () => {
    const members = await seed(9)
    const [res, queries] = await captureQueries(() => api.client.get(`/api/members/${members[0].pk}/`))
    expect(res.status).toBe(200)
    expect((res.data as any).posts.map((p: any) => p.title)).toEqual(['Post 0', 'Post 3', 'Post 6'])
    // member, posts, their author, tag links + tags, comments
    expect(queries.length).toBe(6)
  })

  it('leaves single instances and plain values alone', async () => {
    await seed(2)
    const post = await Post.objects.first()
    const [, queries] = await captureQueries(() => new PostSerializer({ instance: post }).getData())
    // author, tags (links + rows, twice: nested and slugs), comments: as before
    expect(queries.length).toBeGreaterThan(0)
    expect(new ListSerializer({ child: new PostSerializer() }).getPrefetchLookups([1, 2])).toEqual([])
  })
})
