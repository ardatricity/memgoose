import type { AtlasSearchStage } from './aggregation'
import { assertSearchTextPathAllowed, type SearchIndexRegistry } from './search-index-registry'
import { splitWords } from './search-words'

export type AtlasSearchStageDeps = {
  resolveFieldPath: (doc: Record<string, unknown>, path: string) => unknown
  searchIndexRegistry: SearchIndexRegistry | null
  // The word indexes are cached for this model
  model: object
  // Whether docs is the whole collection, not filtered by an earlier stage. The word index uses it
  // to tell how much of its text is still in the collection.
  isWholeCollection: boolean
  // The value of a $limit stage directly after $search, if there is one
  limit?: number
}

// The BM25 parameters of Atlas Search. K1: how soon more repetitions of a word stop raising the
// score. B: how much a long text lowers it.
const K1 = 1.2
const B = 0.75

// Atlas Search stores the length of a text in one byte, so it is only exact below 40 words. From
// there on, the part above 24 is rounded down to 4 significant bits. Equal scores need the same
// rounding.
function roundLength(length: number): number {
  if (length < 40) return length
  const step = 2 ** (28 - Math.clz32(length - 24))
  return 24 + Math.floor((length - 24) / step) * step
}

// WordIndex packs a text number and a word count into one number: textNumber * TEXT_FACTOR + count
const TEXT_FACTOR = 2 ** 24

// Counts the words of texts and keeps the counts, so that a search only has to split texts it hasn't
// seen before. A text is identified by its content, not by its document, so inserts, updates and
// deletes don't have to update the index.
class WordIndex {
  private textNumbers = new Map<string, number>()
  private textLengths: number[] = []
  private textsByWord = new Map<string, number[]>()
  private characters = 0
  private collectionCharacters = 0

  numberOf(text: string): number {
    const known = this.textNumbers.get(text)
    if (known !== undefined) return known

    const number = this.textLengths.length
    const words = splitWords(text)
    const none = number * TEXT_FACTOR
    for (const word of words) {
      const texts = this.textsByWord.get(word)
      if (!texts) this.textsByWord.set(word, [none + 1])
      else if (texts[texts.length - 1] > none) texts[texts.length - 1]++
      else texts.push(none + 1)
    }
    this.textNumbers.set(text, number)
    this.textLengths.push(words.length)
    this.characters += text.length
    return number
  }

  lengthOf(textNumber: number): number {
    return this.textLengths[textNumber]
  }

  // How often the word occurs in each text, indexed by text number
  countsOf(word: string): Uint32Array {
    const counts = new Uint32Array(this.textLengths.length)
    for (const entry of this.textsByWord.get(word) ?? []) {
      const textNumber = Math.floor(entry / TEXT_FACTOR)
      counts[textNumber] = entry - textNumber * TEXT_FACTOR
    }
    return counts
  }

  // Texts that were changed or deleted stay in the index. When they make up more than half of it, it
  // is cleared, and the next search splits the current texts again. The extra 1,000,000 characters
  // keep small collections from being split again too often.
  dropIfOutdated(searchedCharacters: number, isWholeCollection: boolean): void {
    if (isWholeCollection) this.collectionCharacters = searchedCharacters
    const needed = Math.max(searchedCharacters, this.collectionCharacters)
    if (this.characters <= 2 * needed + 1_000_000) return
    this.textNumbers = new Map()
    this.textLengths = []
    this.textsByWord = new Map()
    this.characters = 0
  }
}

const indexes = new WeakMap<object, Map<string, WordIndex>>()

function indexFor(model: object, path: string): WordIndex {
  let byPath = indexes.get(model)
  if (!byPath) indexes.set(model, (byPath = new Map()))
  let index = byPath.get(path)
  if (!index) byPath.set(path, (index = new WordIndex()))
  return index
}

// Only strings are searched. The strings of an array count as one text. The line break between them
// keeps their words apart.
function searchableText(value: unknown): string {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return ''
  return value
    .flat(Infinity)
    .filter(item => typeof item === 'string')
    .join('\n')
}

/**
 * Runs `$search` with the `text` operator: returns the documents that contain any of the query's
 * words, best match first, with the same BM25 scores as Atlas Search. With `matchCriteria: 'all'`,
 * a document has to contain all of the words.
 */
export function runAtlasSearchStage(
  docs: Record<string, unknown>[],
  stage: AtlasSearchStage,
  deps: AtlasSearchStageDeps
): Record<string, unknown>[] {
  const { resolveFieldPath, searchIndexRegistry, model, isWholeCollection, limit } = deps

  if (!stage.text || typeof stage.text.path !== 'string' || typeof stage.text.query !== 'string') {
    throw new Error('memgoose: $search requires text.path and text.query strings')
  }
  const matchCriteria = stage.text.matchCriteria ?? 'any'
  if (matchCriteria !== 'any' && matchCriteria !== 'all') {
    throw new Error('memgoose: $search text.matchCriteria has to be "any" or "all"')
  }

  assertSearchTextPathAllowed(searchIndexRegistry, stage.index, stage.text.path)

  // A word that is in the query twice counts twice
  const queryWords = new Map<string, number>()
  for (const word of splitWords(stage.text.query)) {
    queryWords.set(word, (queryWords.get(word) ?? 0) + 1)
  }
  if (queryWords.size === 0) return []

  const pathRef = stage.text.path.startsWith('$') ? stage.text.path : `$${stage.text.path}`
  const index = indexFor(model, pathRef)
  const textNumbers = new Uint32Array(docs.length)
  let characters = 0
  let textsWithWords = 0
  let totalLength = 0
  for (let i = 0; i < docs.length; i++) {
    const text = searchableText(resolveFieldPath(docs[i], pathRef))
    textNumbers[i] = index.numberOf(text)
    const length = index.lengthOf(textNumbers[i])
    characters += text.length
    totalLength += length
    if (length > 0) textsWithWords++
  }
  const averageLength = totalLength / textsWithWords

  const scores = new Float64Array(docs.length)
  const wordsFound = new Uint32Array(docs.length)
  for (const [word, timesInQuery] of queryWords) {
    const counts = index.countsOf(word)
    let hits = 0
    for (const textNumber of textNumbers) if (counts[textNumber] > 0) hits++
    // The fewer texts have the word, the more it weighs
    const weight = timesInQuery * Math.log(1 + (textsWithWords - hits + 0.5) / (hits + 0.5))
    for (let i = 0; i < docs.length; i++) {
      const count = counts[textNumbers[i]]
      if (count === 0) continue
      wordsFound[i]++
      const relativeLength = roundLength(index.lengthOf(textNumbers[i])) / averageLength
      scores[i] += (weight * count) / (count + K1 * (1 - B + B * relativeLength))
    }
  }
  index.dropIfOutdated(characters, isWholeCollection)

  const wordsNeeded = matchCriteria === 'all' ? queryWords.size : 1
  const found: number[] = []
  for (let i = 0; i < docs.length; i++) if (wordsFound[i] >= wordsNeeded) found.push(i)
  // The sort is stable: documents with equal scores stay in their original order
  found.sort((a, b) => scores[b] - scores[a])
  return found.slice(0, limit).map(i => ({ ...docs[i], score: scores[i] }))
}
