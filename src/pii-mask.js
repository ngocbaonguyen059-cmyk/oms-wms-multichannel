/**
 * Mask the middle 4 digits of phone numbers while preserving outer digits and separators.
 */
export function maskPhone(value) {
  const text = String(value ?? '');
  if (!text) return '';
  return text.replace(/\+?\d[\d\s.-]{6,18}\d/g, match => {
    const digitPositions = [];
    for (let i = 0; i < match.length; i++) {
      if (match[i] >= '0' && match[i] <= '9') digitPositions.push(i);
    }
    if (digitPositions.length < 7) return match;
    const maskCount = Math.min(4, digitPositions.length - 2);
    const start = Math.floor((digitPositions.length - maskCount) / 2);
    const chars = [...match];
    for (let i = start; i < start + maskCount; i++) chars[digitPositions[i]] = '*';
    return chars.join('');
  });
}

function maskSegment(segment) {
  const trimmed = segment.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 4) return '*'.repeat(trimmed.length);
  const keepStart = Math.min(3, Math.floor(trimmed.length / 4));
  return `${trimmed.slice(0, keepStart)}****`;
}

/**
 * Mask sensitive street details and any embedded phone numbers in a customer address.
 */
export function maskAddress(value) {
  const withMaskedPhones = maskPhone(value);
  const trimmed = withMaskedPhones.trim();
  if (!trimmed) return '';
  const parts = trimmed.split(',').map(part => part.trim()).filter(Boolean);
  if (parts.length >= 2) {
    const keepTailCount = parts.length >= 3 ? 2 : 1;
    const maskedHead = parts.slice(0, parts.length - keepTailCount).map(maskSegment);
    return [...maskedHead, ...parts.slice(parts.length - keepTailCount)].join(', ');
  }
  const words = trimmed.split(/\s+/);
  if (words.length >= 3) {
    return `${words[0]} **** ${words[words.length - 1]}`;
  }
  return maskSegment(trimmed);
}
