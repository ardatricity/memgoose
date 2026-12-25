import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert'
import { Schema, model } from '../index'

// The expected scores are those of Atlas Search in MongoDB 9.0.9 for the same documents and queries
function assertScore(actual: unknown, expected: number) {
  assert.ok(
    typeof actual === 'number' && Math.abs(actual - expected) < 0.00001,
    `score ${actual}, expected ${expected}`
  )
}

describe('$search aggregation', () => {
  interface Doc {
    title: string
    body: string
  }

  const dynamicSchema = new Schema<Doc>({ title: String, body: String }, { autoSearchIndex: true })

  dynamicSchema.searchIndex({
    name: 'dyn',
    type: 'search',
    definition: { mappings: { dynamic: true } }
  })

  const DynamicModel = model('AtlasSearchDyn', dynamicSchema)

  const staticSchema = new Schema<Doc>({ title: String, body: String })
  staticSchema.searchIndex({
    name: 'static_idx',
    type: 'search',
    definition: {
      mappings: {
        dynamic: false,
        fields: {
          title: { type: 'string' }
        }
      }
    }
  })

  const StaticModel = model('AtlasSearchStatic', staticSchema)

  beforeEach(async () => {
    await DynamicModel.deleteMany({})
    await StaticModel.deleteMany({})
  })

  it('filters with text operator (dynamic index)', async () => {
    await DynamicModel.insertMany([
      { title: 'Apple Pie', body: 'dessert' },
      { title: 'Carrot', body: 'vegetable' }
    ])

    const results = await DynamicModel.aggregate([
      {
        $search: {
          index: 'dyn',
          text: { path: 'title', query: 'apple' }
        }
      }
    ])

    assert.strictEqual(results.length, 1)
    assert.strictEqual(results[0].title, 'Apple Pie')
    assert.ok(typeof results[0].score === 'number')
  })

  it('exposes search score in later stages with $meta searchScore', async () => {
    await DynamicModel.insertMany([
      { title: 'Apple Pie', body: 'dessert' },
      { title: 'Carrot', body: 'vegetable' }
    ])

    const results = await DynamicModel.aggregate([
      {
        $search: {
          index: 'dyn',
          text: { path: 'title', query: 'apple' }
        }
      },
      {
        $project: {
          _id: 0,
          title: 1,
          relevance: { $meta: 'searchScore' }
        }
      }
    ])

    assert.strictEqual(results.length, 1)
    assert.strictEqual(results[0].title, 'Apple Pie')
    assertScore(results[0].relevance, 0.27726)
    assert.ok(!('score' in results[0]))
  })

  it('supports $addFields with $meta searchScore', async () => {
    await DynamicModel.insertMany([{ title: 'alpha beta', body: 'x' }])

    const results = await DynamicModel.aggregate([
      {
        $search: {
          index: 'dyn',
          text: { path: 'title', query: 'alpha' }
        }
      },
      { $addFields: { fromMeta: { $meta: 'searchScore' } } },
      { $project: { _id: 0, title: 1, fromMeta: 1 } }
    ])

    assert.strictEqual(results.length, 1)
    assertScore(results[0].fromMeta, 0.13076)
  })

  it('throws for unsupported $meta key', async () => {
    await DynamicModel.insertMany([{ title: 'Apple', body: 'x' }])

    await assert.rejects(
      () =>
        DynamicModel.aggregate([
          {
            $search: {
              index: 'dyn',
              text: { path: 'title', query: 'apple' }
            }
          },
          {
            $project: {
              _id: 0,
              bad: { $meta: 'textScore' }
            }
          }
        ]),
      /unsupported \$meta/
    )
  })

  it('requires path in mappings when not dynamic', async () => {
    await StaticModel.insertMany([{ title: 'ok', body: 'hidden' }])

    await assert.rejects(
      () =>
        StaticModel.aggregate([
          {
            $search: {
              index: 'static_idx',
              text: { path: 'body', query: 'hidden' }
            }
          }
        ]),
      /not indexed/
    )
  })

  it('allows declared path on static index', async () => {
    await StaticModel.insertMany([{ title: 'hello world', body: 'x' }])

    const results = await StaticModel.aggregate([
      {
        $search: {
          index: 'static_idx',
          text: { path: 'title', query: 'hello world' }
        }
      }
    ])

    assert.strictEqual(results.length, 1)
  })

  it('works without searchIndex (permissive)', async () => {
    const looseSchema = new Schema<Doc>({ title: String })
    const Loose = model('AtlasSearchLoose', looseSchema)
    await Loose.deleteMany({})
    await Loose.insertMany([{ title: 'alpha beta' }, { title: 'gamma' }])

    const results = await Loose.aggregate([
      {
        $search: {
          text: { path: 'title', query: 'alpha' }
        }
      }
    ])

    assert.strictEqual(results.length, 1)
    assert.strictEqual(results[0].title, 'alpha beta')
  })

  it('runs $search first then $match, $sort, and $project (Atlas pipeline order)', async () => {
    await DynamicModel.insertMany([
      { title: 'red apple', body: 'fruit' },
      { title: 'green apple', body: 'fruit' },
      { title: 'car', body: 'vehicle' }
    ])

    const results = await DynamicModel.aggregate([
      {
        $search: {
          index: 'dyn',
          text: { path: 'title', query: 'apple' }
        }
      },
      { $match: { body: 'fruit' } },
      { $sort: { score: -1, title: 1 } },
      { $project: { _id: 0, title: 1, score: 1 } }
    ])

    assert.strictEqual(results.length, 2)
    assert.ok(results.every(r => typeof r.score === 'number'))
    assert.deepStrictEqual(
      results.map(r => r.title),
      ['green apple', 'red apple']
    )
  })

  it('chains $search with $addFields, $skip, $limit, and $facet', async () => {
    await DynamicModel.insertMany([
      { title: 'zebra apple', body: 'z' },
      { title: 'apple jam', body: 'a' },
      { title: 'plain', body: 'p' }
    ])

    const [row] = (await DynamicModel.aggregate([
      {
        $search: {
          index: 'dyn',
          text: { path: 'title', query: 'apple' }
        }
      },
      { $addFields: { source: 'atlas' } },
      { $sort: { title: 1 } },
      { $skip: 1 },
      {
        $facet: {
          titles: [{ $project: { _id: 0, title: 1 } }],
          total: [{ $count: 'c' }]
        }
      }
    ])) as { total: { c: number }[]; titles: { title: string }[] }[]

    assert.ok(row && typeof row === 'object')
    assert.strictEqual(row.total[0].c, 1)
    assert.strictEqual(row.titles.length, 1)
    assert.match(row.titles[0].title, /apple/i)
  })

  it('returns no rows when query tokenizes to nothing', async () => {
    await DynamicModel.insertMany([{ title: 'only', body: 'x' }])

    const results = await DynamicModel.aggregate([
      {
        $search: {
          index: 'dyn',
          text: { path: 'title', query: '   \t  ' }
        }
      }
    ])

    assert.strictEqual(results.length, 0)
  })

  it('returns no rows for empty string text query', async () => {
    await DynamicModel.insertMany([{ title: 'only', body: 'x' }])

    const results = await DynamicModel.aggregate([
      {
        $search: {
          index: 'dyn',
          text: { path: 'title', query: '' }
        }
      }
    ])

    assert.strictEqual(results.length, 0)
  })

  it('throws when text.path or text.query are missing', async () => {
    await DynamicModel.insertMany([{ title: 'x', body: 'y' }])

    await assert.rejects(
      () =>
        DynamicModel.aggregate([
          // intentional bad stage for runtime validation
          { $search: { index: 'dyn', text: { path: 'title' } } }
        ]),
      /text\.path and text\.query/
    )

    await assert.rejects(
      () =>
        DynamicModel.aggregate([
          // intentional bad stage for runtime validation
          { $search: { index: 'dyn', text: { query: 'x' } } }
        ]),
      /text\.path and text\.query/
    )
  })

  it('throws for unknown search index when registry exists', async () => {
    await StaticModel.insertMany([{ title: 'ok', body: 'x' }])

    await assert.rejects(
      () =>
        StaticModel.aggregate([
          {
            $search: {
              index: 'does_not_exist',
              text: { path: 'title', query: 'ok' }
            }
          }
        ]),
      /unknown search index/
    )
  })

  it('throws when index is omitted but only a named search index exists', async () => {
    await StaticModel.insertMany([{ title: 'ok', body: 'x' }])

    await assert.rejects(
      () =>
        StaticModel.aggregate([
          {
            $search: {
              text: { path: 'title', query: 'ok' }
            }
          }
        ]),
      /unknown search index "default"/
    )
  })

  it('rejects $vectorSearch against a text search index', async () => {
    await StaticModel.insertMany([{ title: 'ok', body: 'x' }])

    await assert.rejects(
      () =>
        StaticModel.aggregate([
          {
            $vectorSearch: {
              index: 'static_idx',
              path: 'title',
              queryVector: [1],
              limit: 5
            }
          }
        ]),
      /unknown vector search index/
    )
  })

  it('throws when text operator is missing', async () => {
    await DynamicModel.insertMany([{ title: 'x', body: 'y' }])

    await assert.rejects(
      () =>
        DynamicModel.aggregate([
          // intentional bad stage for runtime validation
          { $search: { index: 'dyn' } }
        ]),
      /text\.path and text\.query/
    )
  })
})

describe('$search ranking', () => {
  type Doc = { place: number; text: unknown; other?: string }
  type Hit = [place: number, score: number]

  const words = (count: number) => Array.from({ length: count }, (_, i) => `word${i}`).join(' ')

  // Creates a new model with one document for each text. A document's place is its index in texts.
  let models = 0
  async function collectionOf(texts: unknown[]) {
    const schema = new Schema<Doc>({ place: Number, text: Schema.Types.Mixed, other: String })
    const Texts = model<Doc>(`AtlasSearchRanking${models++}`, schema)
    await Texts.insertMany(texts.map((text, place) => ({ place, text })))
    return Texts
  }

  async function assertHits(
    Texts: Awaited<ReturnType<typeof collectionOf>>,
    query: string,
    expected: Hit[],
    path = 'text'
  ) {
    const results = await Texts.aggregate([{ $search: { text: { path, query } } }])
    assert.deepStrictEqual(
      results.map(r => r.place),
      expected.map(([place]) => place),
      `documents found with "${query}"`
    )
    expected.forEach(([, score], i) => assertScore(results[i].score, score))
  }

  it('finds documents with any of the words, best match first', async () => {
    const Texts = await collectionOf([
      'The quick brown fox jumps over the lazy dog',
      'A brown bear and a brown fox share the river',
      'Foxes are quick',
      'The dog sleeps',
      'İstanbul’da kahverengi tilki, hızlı köpek',
      'Release 2.5 of fox-tools, by John’s team'
    ])

    // prettier-ignore
    const searches: [query: string, expected: Hit[]][] = [
      ['fox', [[5, 0.28444], [0, 0.26877], [1, 0.25473]]],
      ['brown fox', [[1, 0.80814], [0, 0.66801], [5, 0.28444]]],
      ['brown brown fox', [[1, 1.36154], [0, 1.06725], [5, 0.28444]]],
      ['quick cat', [[2, 0.59643], [0, 0.39924]]],
      ['FOXES', [[2, 0.89233]]],
      ['fo', []],
      ['cat', []],
      ['fox-tools', [[5, 0.91659], [0, 0.26877], [1, 0.25473]]],
      ['2.5', [[5, 0.63215]]],
      ['5', []],
      ['john’s', [[5, 0.63215]]],
      ['john', []],
      ['KÖPEK', [[4, 0.76619]]],
      ['istanbul’da tilki', [[4, 1.53238]]]
    ]
    for (const [query, expected] of searches) await assertHits(Texts, query, expected)
  })

  it('finds only documents with all of the words with matchCriteria', async () => {
    const Texts = await collectionOf(['red fox', 'red', 'fox', 'red red fox jumps', 'blue'])
    const search = async (query: string, matchCriteria: unknown) =>
      (await Texts.aggregate([{ $search: { text: { path: 'text', query, matchCriteria } } }])).map(
        r => r.place
      )

    assert.deepStrictEqual(await search('red fox', 'any'), [0, 3, 1, 2])
    assert.deepStrictEqual(await search('red fox', 'all'), [0, 3])
    assert.deepStrictEqual(await search('red red', 'all'), [1, 3, 0])
    assert.deepStrictEqual(await search('red cat', 'all'), [])
    await assert.rejects(() => search('red fox', 'some'), /matchCriteria has to be/)
  })

  it('counts a long text against a hit', async () => {
    const Texts = await collectionOf([
      'red',
      ...[38, 39, 40, 41, 99].map(count => `red ${words(count)}`),
      `red red ${words(298)}`,
      'blue',
      ''
    ])

    // Atlas Search rounds lengths from 40 words on, so texts of 40 and 41 words score the same
    // prettier-ignore
    await assertHits(Texts, 'red', [
      [0, 0.13888], [1, 0.10141], [2, 0.10069], [3, 0.10069], [4, 0.09929], [5, 0.07219], [6, 0.06207]
    ])
  })

  it('splits text of other scripts into words', async () => {
    const Texts = await collectionOf([
      '日本語のテスト',
      '搜索测试',
      'ภาษาไทย ทดสอบ',
      'צה"ל שלום',
      'naïve cafe\u0301',
      'happy 👍🏽 1️⃣',
      'foo_bar foo.bar foo/bar'
    ])

    const searches: [query: string, expected: Hit[]][] = [
      ['日本', [[0, 1.22554]]],
      ['本', [[0, 0.61277]]],
      ['テスト', [[0, 0.61277]]],
      ['テ', []],
      ['测试', [[1, 1.36905]]],
      ['ภาษาไทย', [[2, 0.89387]]],
      ['ภาษา', []],
      ['צה"ל', [[3, 0.89387]]],
      ['naïve', [[4, 0.89387]]],
      ['naive', []],
      ['cafe', []],
      ['👍🏽', [[5, 0.77532]]],
      ['👍', []],
      ['1', []],
      ['foo', [[6, 0.68453]]],
      ['foo_bar', [[6, 0.68453]]]
    ]
    for (const [query, expected] of searches) await assertHits(Texts, query, expected)
  })

  it('treats symbols, joined words and very long words like Atlas Search', async () => {
    const Texts = await collectionOf([
      '★★★★★ great',
      'great phone case',
      'bad',
      '♪ song ♫',
      '🇹🇷🇩🇪 flags',
      'family 👨‍👩‍👧',
      'ΣΟΦΟΣ word',
      'a‿b joined',
      `${'x'.repeat(300)} tail`,
      'צ׳יפס צה"ל'
    ])

    // prettier-ignore
    await assertHits(Texts, 'great', [[1, 0.64418], [0, 0.44897]])
    const searches: [query: string, expected: Hit[]][] = [
      ['★', [[0, 1.36468]]],
      ['♫', [[3, 0.86627]]],
      ['🇩🇪', [[4, 0.86627]]],
      ['👨‍👩‍👧', [[5, 1.0131]]],
      ['👨', []],
      ['σοφοσ', [[6, 1.0131]]],
      ['σοφος', []],
      ['a‿b', [[7, 1.0131]]],
      ['b', []],
      // A word has at most 255 characters. The rest is the next word.
      ['x'.repeat(255), [[8, 0.86627]]],
      ['x'.repeat(45), [[8, 0.86627]]],
      ['צ׳יפס', [[9, 1.0131]]],
      ['יפס', []]
    ]
    for (const [query, expected] of searches) await assertHits(Texts, query, expected)
  })

  it('splits long rows of characters without a word quickly', async () => {
    const start = performance.now()
    for (const row of ['\u200C', '\u{E0061}', '_', '‿', '\u0301', '"', '👨\u200D', 'カ', '1,']) {
      for (const before of ['', 'a', 'א', '1,']) {
        const Texts = await collectionOf([before + row.repeat(20_000) + ' red'])
        assert.strictEqual(
          (await Texts.aggregate([{ $search: { text: { path: 'text', query: 'red' } } }])).length,
          1
        )
      }
    }
    // This takes well under a second. If the time grew faster than the text, it would take minutes.
    assert.ok(performance.now() - start < 10_000)
  })

  it('searches strings only, also those in an array', async () => {
    const Texts = await collectionOf([
      42,
      '42 red',
      ['red fox', 'green'],
      ['red', 5, ['red']],
      { a: 'red' },
      null,
      true,
      undefined
    ])

    await assertHits(Texts, '42', [[1, 0.4735]])
    // prettier-ignore
    await assertHits(Texts, 'red', [[3, 0.08695], [1, 0.06446], [2, 0.05434]])
    await assertHits(Texts, 'fox green', [[2, 0.79835]])
    for (const query of ['5', 'true', 'object']) await assertHits(Texts, query, [])
  })

  it('searches a field of nested documents', async () => {
    const Texts = await collectionOf([
      [{ name: 'red fox' }, { name: 'green' }],
      { name: 'red' },
      'red'
    ])

    // prettier-ignore
    await assertHits(Texts, 'red', [[1, 0.10418], [0, 0.0688]], 'text.name')
    await assertHits(Texts, 'fox green', [[0, 0.52313]], 'text.name')
  })

  it('follows inserts, updates and deletes', async () => {
    const Texts = await collectionOf(['red fox', 'red fox', 'blue bird'])
    // prettier-ignore
    await assertHits(Texts, 'red', [[0, 0.21364], [1, 0.21364]])
    await assertHits(Texts, 'bird', [[2, 0.44583]])

    await Texts.updateOne({ place: 1 }, { $set: { text: 'green fox fox' } })
    await Texts.create({ place: 3, text: 'red red bird' })
    // prettier-ignore
    await assertHits(Texts, 'red', [[3, 0.41015], [0, 0.34314]])
    // prettier-ignore
    await assertHits(Texts, 'fox', [[1, 0.41015], [0, 0.34314]])

    await Texts.deleteMany({ place: { $in: [0, 2] } })
    await assertHits(Texts, 'red', [[3, 0.43322]])
    await assertHits(Texts, 'fox', [[1, 0.43322]])
  })

  it('finds the current text only, also after many long ones', async () => {
    const Texts = await collectionOf(['red fox', 'blue bird'])
    const placesOf = async (query: string) =>
      (await Texts.aggregate([{ $search: { text: { path: 'text', query } } }])).map(r => r.place)

    for (let i = 0; i < 30; i++) {
      await Texts.updateOne({ place: 0 }, { $set: { text: `red${i} ${words(10_000)}` } })
      assert.deepStrictEqual(await placesOf(`red${i} bird`), [1, 0])
      assert.deepStrictEqual(await placesOf('red0'), i === 0 ? [0] : [])
    }
  })

  it('keeps the fields of a collection apart', async () => {
    const Texts = await collectionOf(['red fox', 'blue bird'])
    await Texts.updateOne({ place: 1 }, { $set: { other: 'red fox' } })

    const placesOf = async (path: string) =>
      (await Texts.aggregate([{ $search: { text: { path, query: 'red' } } }])).map(r => r.place)
    assert.deepStrictEqual(await placesOf('text'), [0])
    assert.deepStrictEqual(await placesOf('other'), [1])
  })

  it('returns the best matches with a $limit right after it', async () => {
    const Texts = await collectionOf(['red fox runs', 'red', 'blue', 'red red fox'])
    const hits = async (...stages: ({ $limit: number } | { $skip: number })[]) =>
      (
        await Texts.aggregate([
          { $search: { text: { path: 'text', query: 'red fox' } } },
          ...stages
        ])
      ).map(r => [r.place, r.score])

    const all = await hits()
    assert.deepStrictEqual(
      all.map(([place]) => place),
      [3, 0, 1]
    )
    assert.deepStrictEqual(await hits({ $limit: 2 }), all.slice(0, 2))
    assert.deepStrictEqual(await hits({ $limit: 9 }), all)
    assert.deepStrictEqual(await hits({ $skip: 1 }, { $limit: 1 }), [all[1]])
  })

  it('ranks inside $facet', async () => {
    const Texts = await collectionOf(['red fox', 'green fox fox', 'blue bird', 'red red bird'])
    const [facets] = await Texts.aggregate<{ red: Doc[]; count: { n: number }[] }>([
      {
        $facet: {
          red: [{ $search: { text: { path: 'text', query: 'red' } } }, { $limit: 1 }],
          count: [{ $count: 'n' }]
        }
      }
    ])

    assert.deepStrictEqual(
      facets.red.map(r => r.place),
      [3]
    )
    assert.strictEqual(facets.count[0].n, 4)
  })

  it('ranks only the documents that an earlier $match leaves', async () => {
    const Texts = await collectionOf(['red fox', 'green fox fox', 'blue bird', 'red red bird'])
    const results = await Texts.aggregate([
      { $match: { place: { $in: [1, 3] } } },
      { $search: { text: { path: 'text', query: 'red' } } }
    ])

    assert.deepStrictEqual(
      results.map(r => r.place),
      [3]
    )
    assertScore(results[0].score, 0.43322)
    // prettier-ignore
    await assertHits(Texts, 'red', [[3, 0.41015], [0, 0.34314]])
  })
})
