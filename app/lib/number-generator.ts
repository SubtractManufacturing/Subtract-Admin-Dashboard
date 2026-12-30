import { db } from "./db/index.js"
import { orders, quotes } from "./db/schema.js"
import { like, eq, sql } from 'drizzle-orm'

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]
type Executor = typeof db | Tx

type NumberType = 'order' | 'quote'

interface GenerateNumberOptions {
  type: NumberType
  year?: number
  executor?: Executor
}

/** The next free number as of now. Nothing is reserved: to insert it, use {@link allocateOrderNumber}. */
export async function generateHumanReadableNumber({ type, year, executor = db }: GenerateNumberOptions): Promise<string> {
  const currentYear = year || new Date().getFullYear()
  const yearSuffix = currentYear.toString().slice(-2)
  
  // Define letter sequences (Z, Y, X, W, V, U, T, S, R, Q, P, O, N, M, L, K, J, I, H, G, F, E, D, C, B, A)
  const letterSequence = ['Z', 'Y', 'X', 'W', 'V', 'U', 'T', 'S', 'R', 'Q', 'P', 'O', 'N', 'M', 'L', 'K', 'J', 'I', 'H', 'G', 'F', 'E', 'D', 'C', 'B', 'A']
  
  // Get the current letter and find the latest number for this year
  let currentLetter = letterSequence[0] // Start with 'Z'
  let currentNumber = 1
  
  // Find ALL numbers for this year and find the highest sequence
  // We need to check all records because we must order by the actual number value, not createdAt
  const column = type === 'order' ? orders.orderNumber : quotes.quoteNumber
  const existing = await executor
    .select({ number: column })
    .from(type === 'order' ? orders : quotes)
    .where(like(column, `${yearSuffix}%`))

  // Find the record with the highest sequence number
  let highestLetterIndex = 0
  let highestSequence = 0

  for (const { number } of existing) {
    // Parse the number - supports both base format (25Z01001) and suffixed format (25Z01001-B)
    // The suffix (e.g., -A, -B, -AB) is optional and used for related orders
    const match = number.match(/^\d{2}([A-Z])(\d{5})(?:-[A-Z]+)?$/)
    if (!match) continue
    const letterIndex = letterSequence.indexOf(match[1])
    const sequence = parseInt(match[2], 10)

    // Compare: higher letter index means further in sequence (Z=0, Y=1, etc.)
    // A higher letter index OR same letter with higher sequence wins
    // Note: We compare base sequences only - suffixes like -A, -B are variants of the same base
    if (letterIndex > highestLetterIndex ||
        (letterIndex === highestLetterIndex && sequence > highestSequence)) {
      highestLetterIndex = letterIndex
      highestSequence = sequence
    }
  }

  // Increment from the highest found
  if (highestSequence >= 99999) {
    // Need to move to the next letter
    if (highestLetterIndex >= letterSequence.length - 1) {
      throw new Error(`Maximum number reached for year ${currentYear}`)
    }
    currentLetter = letterSequence[highestLetterIndex + 1]
  } else if (highestSequence > 0) {
    currentLetter = letterSequence[highestLetterIndex]
    currentNumber = highestSequence + 1
  }

  // Format the number (5 digits with leading zeros)
  const formattedNumber = currentNumber.toString().padStart(5, '0')
  
  return `${yearSuffix}${currentLetter}${formattedNumber}`
}

/**
 * The order number to insert in this transaction. Allocations wait for each
 * other until commit, across every web process, so two orders never share one
 * (`order_number` has no unique constraint to catch it).
 *
 * Call it right before the insert, after locking the quote and the customer
 * account and after any file copying: everyone else waits from here on.
 */
export async function allocateOrderNumber(tx: Tx, year?: number): Promise<string> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('order-number'))`)
  return generateHumanReadableNumber({ type: 'order', year, executor: tx })
}

export async function getNextOrderNumber(year?: number): Promise<string> {
  return generateHumanReadableNumber({ type: 'order', year })
}

/**
 * Generates a unique order number with retry logic to handle race conditions.
 * This function will retry up to maxRetries times if a duplicate is detected.
 * Use this function when creating orders in high-concurrency scenarios.
 */
export async function generateUniqueOrderNumber(year?: number, maxRetries = 5): Promise<string> {
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    const orderNumber = await getNextOrderNumber(year)
    
    // Check if this order number already exists
    const existing = await db
      .select({ id: orders.id })
      .from(orders)
      .where(eq(orders.orderNumber, orderNumber))
      .limit(1)
    
    if (existing.length === 0) {
      return orderNumber
    }
    
    // If duplicate found, wait a small random amount and retry
    // This helps stagger concurrent requests
    console.warn(`Order number ${orderNumber} already exists, retrying (attempt ${attempt + 1}/${maxRetries})`)
    await new Promise(resolve => setTimeout(resolve, Math.random() * 100 + 50))
  }
  
  // If all retries fail, throw an error
  throw new Error('Failed to generate unique order number after maximum retries')
}

export function nextQuoteNumberFromExisting(existing: string[], now = new Date()): string {
  const year = now.getFullYear().toString().slice(-2)
  const month = (now.getMonth() + 1).toString()
  const prefix = `Q${year}${month}-`
  let letter = 'A'
  let sequence = 99

  for (const value of existing) {
    const match = /^Q(\d{2})(\d{1,2})-([A-Z])(\d+)$/.exec(value)
    if (!match || `Q${match[1]}${match[2]}-` !== prefix) continue
    const candidateLetter = match[3]
    const candidateSequence = Number(match[4])
    if (
      candidateLetter.charCodeAt(0) > letter.charCodeAt(0) ||
      (candidateLetter === letter && candidateSequence > sequence)
    ) {
      letter = candidateLetter
      sequence = candidateSequence
    }
  }

  if (sequence >= 999) {
    letter = String.fromCharCode(letter.charCodeAt(0) + 1)
    if (letter > 'Z') throw new Error(`Maximum number reached for month ${year}/${month}`)
    sequence = 99
  }
  return `${prefix}${letter}${String(sequence + 1).padStart(3, '0')}`
}

export async function getNextQuoteNumber(executor: Executor = db): Promise<string> {
  const now = new Date()
  const year = now.getFullYear().toString().slice(-2)
  const month = (now.getMonth() + 1).toString()

  const latestQuotes = await executor
    .select({ quoteNumber: quotes.quoteNumber })
    .from(quotes)
    .where(like(quotes.quoteNumber, `Q${year}${month}-%`))
  return nextQuoteNumberFromExisting(latestQuotes.map((quote) => quote.quoteNumber), now)
}

/**
 * Make everyone who numbers a quote wait until this transaction ends. Take it
 * before the customer account's lock; the RFQ import (`rfq-intake/postgres.server.ts`)
 * uses the same key in the same order.
 */
export async function lockQuoteNumbers(tx: Tx): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('rfq-intake-quote-number'))`)
}

/**
 * Insert a quote under the next free number. `insert` must do nothing on a
 * quote number conflict: someone can still type the same number by hand, and
 * then this moves on to the next one. Call {@link lockQuoteNumbers} first.
 */
export async function insertWithNextQuoteNumber<T>(
  tx: Tx,
  insert: (quoteNumber: string) => Promise<T[]>,
): Promise<T[]> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const rows = await insert(await getNextQuoteNumber(tx))
    if (rows.length > 0) return rows
  }
  throw new Error('Failed to generate unique quote number after maximum retries')
}
