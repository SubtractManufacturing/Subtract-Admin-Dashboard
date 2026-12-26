/**
 * Phone number formatting and validation utilities
 * Supports US phone numbers with automatic +1 (XXX) XXX-XXXX formatting
 */

/** The 10 digits of a complete US number, or null for anything else. */
function usNumberDigits(value: string): string | null {
  const text = value.trim();
  if (!/^\+?[\d\s().-]+$/.test(text)) return null; // an extension or other text
  const digits = text.replace(/\D/g, '');
  if (text.startsWith('+') && !digits.startsWith('1')) return null; // from abroad
  return digits.match(/^1?([2-9]\d{9})$/)?.[1] ?? null;
}

/**
 * Format a phone number to +1 (XXX) XXX-XXXX, both when a stored number is
 * shown and on every keystroke. Only a complete US number, or one being typed
 * into this format, is changed: numbers from abroad, extensions and short
 * numbers stay as they are, because the form saves what it shows.
 */
export function formatPhoneNumber(value: string): string {
  const complete = usNumberDigits(value);
  if (complete) {
    return `+1 (${complete.slice(0, 3)}) ${complete.slice(3, 6)}-${complete.slice(6)}`;
  }

  // Being typed: the first digit, or what this function returned plus an edit.
  if (!/^\d$/.test(value) && !value.startsWith('+1 (')) return value;
  const digits = getPhoneDigits(value);
  if (digits.length >= 10) return value;
  if (digits.length === 0) return '';
  if (digits.length <= 3) return `+1 (${digits}`;
  if (digits.length <= 6) return `+1 (${digits.slice(0, 3)}) ${digits.slice(3)}`;
  return `+1 (${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
}

/**
 * Validate a US phone number
 * Returns true if the phone number has exactly 10 digits (after removing +1 and formatting)
 */
export function isValidPhoneNumber(value: string): boolean {
  return usNumberDigits(value) !== null;
}

/**
 * Extract raw digits from a formatted phone number
 * Returns just the 10-digit number without country code
 */
export function getPhoneDigits(value: string): string {
  const digits = value.replace(/\D/g, '');
  return digits.startsWith('1') ? digits.slice(1) : digits;
}

/**
 * Get the database-friendly format (with +1 prefix)
 * This is what should be stored in the database
 */
export function getStorageFormat(value: string): string {
  const digits = usNumberDigits(value);
  return digits ? `+1${digits}` : value; // Return as-is if not valid
}
