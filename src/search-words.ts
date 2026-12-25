// Splits a text into lowercase words at the word boundaries of Unicode (UAX #29), like the default
// analyzer of Atlas Search, lucene.standard.

const any = (...patterns: string[]) => `(?:${patterns.join('|')})`

// A row of letters and digits is one word. Some punctuation doesn't end it: between two letters
// (don't, u.s.a) or between two digits (3.14, 1,000).
const lettersAndDigits = (
  letter: string,
  digit: string,
  betweenLetters: string,
  betweenDigits: string
) =>
  any(
    `${letter}(?:(?:${betweenLetters})?${letter})*`,
    `${digit}(?:(?:${betweenDigits})?${digit})*`
  ) + '+'

// A joiner such as _ connects the parts on both sides of it. Of several joiners in a row, only the
// first can start a match: trying each of them would take quadratic time.
const joined = (part: string, joiner: string) =>
  `(?:(?=${joiner})(?<!${joiner})(?:${joiner})+)?${part}(?:(?:${joiner})+${part})*(?:${joiner})*`

// For text without any character above U+007F, where a much simpler and faster expression is enough
const ASCII_WORD = new RegExp(
  joined(lettersAndDigits('[a-z]', '[0-9]', "['.:]", "['.,;]"), '_'),
  'g'
)
const NOT_ASCII = /[^\x00-\x7F]/ // eslint-disable-line no-control-regex

function unicodeWord(): RegExp {
  // Accents, vowel signs and invisible characters belong to the character before them, except the
  // zero width space, which separates words. They have to be a single character class: with two that
  // overlap, matching would take exponential time.
  const marks = String.raw`(?:(?!\u200B)[\p{Grapheme_Extend}\p{Mc}\p{Emoji_Modifier}\p{Cf}])*`

  // Atlas Search uses Unicode 12, where symbols such as ★, ♪ and the playing cards are pictographs.
  // In newer versions they aren't, so \p{Extended_Pictographic} doesn't include them.
  const symbols = String.raw`\u2388\u2605\u2607-\u2612\u2616-\u2685\u2690-\u2704\u270E-\u2711\u2765-\u2767\u{1F000}-\u{1F0F5}\u{1F10D}-\u{1F10F}\u{1F12F}\u{1F16C}-\u{1F16F}\u{1F1AD}\u{1F260}-\u{1F3F6}\u{1F4FE}\u{1F546}-\u{1F5F9}\u{1F6C6}-\u{1F6F2}\u{1F774}-\u{1F77F}\u{1F7D5}-\u{1F7D9}\u{1F8B0}-\u{1F8D8}\u{1FA00}-\u{1FBFF}`
  const picture = String.raw`[\p{Extended_Pictographic}\p{Emoji_Modifier}${symbols}]${marks}`
  const emoji = any(
    String.raw`[#*]\uFE0F?\u20E3`,
    String.raw`\p{Regional_Indicator}{2}${marks}`,
    String.raw`${picture}(?:(?<=\u200D)${picture})*`
  )

  // Scripts without spaces between words. Every Chinese character and every Hiragana letter is a word
  // of its own. A row of Katakana is one word, and so is a row of letters of a Southeast Asian script.
  const chineseOrHiragana = String.raw`[\p{Script=Han}\p{Script=Hiragana}]${marks}`
  const katakana = String.raw`[\p{Script=Katakana}\u3031-\u3035\u309B\u309C\u30A0\u30FC\uFF70]`
  const southeastAsian = String.raw`[\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}\p{Script=Tai_Le}\p{Script=New_Tai_Lue}\p{Script=Tai_Tham}\p{Script=Tai_Viet}\p{Script=Ahom}]`

  // Signs that the word boundary rules treat as letters although they aren't \p{Alphabetic}, such as
  // the Hebrew ׳
  const letterSigns = String.raw`\u02C2-\u02C5\u02D2-\u02D7\u02DE\u02DF\u02ED\u02EF-\u02FF\u055B\u055C\u055E\u05F3\uA720\uA721\uA789\uA78A\uAB5B`
  const otherLetter = String.raw`(?!\p{Ideographic}|\p{Script=Hiragana}|\p{Grapheme_Extend}|\p{Mc}|${katakana}|${southeastAsian})[\p{Alphabetic}${letterSigns}]`
  // Quotation marks can be part of a Hebrew word: צה"ל
  const hebrewQuote = String.raw`(?:(?=['"])(?<=\p{Script=Hebrew}${marks})(?:'|"(?=\p{Script=Hebrew})))?`
  const letter = `(?:[a-z]|${otherLetter})${marks}${hebrewQuote}`
  const digit = String.raw`[\p{Nd}\u066B]${marks}`
  const inBoth = String.raw`'.\u2018\u2019\u2024\uFE52\uFF07\uFF0E`
  const betweenLetters = String.raw`[${inBoth}:\xB7\u0387\u05F4\u2027\uFE13\uFE55\uFF1A]${marks}`
  const betweenDigits = String.raw`[${inBoth},;\u037E\u0589\u060C\u060D\u066C\u07F8\u2044\uFE10\uFE14\uFE50\uFE54\uFF0C\uFF1B]${marks}`

  const word = joined(
    any(`(?:${katakana}${marks})+`, lettersAndDigits(letter, digit, betweenLetters, betweenDigits)),
    String.raw`[\p{Pc}\u202F]${marks}`
  )
  return new RegExp(
    any(word, emoji, chineseOrHiragana, String.raw`(?:(?=[\p{L}\p{M}])${southeastAsian}${marks})+`),
    'gu'
  )
}

let UNICODE_WORD: RegExp | undefined

// Atlas Search lowercases every character on its own. toLowerCase() alone would turn İ into two
// characters, and a Σ at the end of a word into ς.
const lowerCase = (text: string) =>
  text.replace(/[İΣ]/g, c => (c === 'İ' ? 'i' : 'σ')).toLowerCase()

// Atlas Search splits longer words into pieces of this length
const MAX_WORD_LENGTH = 255

export function splitWords(text: string): string[] {
  const words = NOT_ASCII.test(text)
    ? lowerCase(text).match((UNICODE_WORD ??= unicodeWord()))
    : text.toLowerCase().match(ASCII_WORD)
  if (!words) return []

  if (text.length > MAX_WORD_LENGTH && words.some(word => word.length > MAX_WORD_LENGTH)) {
    return words.flatMap(word => word.match(/.{1,255}/gs) ?? [])
  }
  return words
}
