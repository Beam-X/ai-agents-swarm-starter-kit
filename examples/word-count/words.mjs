export function countWords(text) {
  return text.split(' ').filter(Boolean).length;
}
