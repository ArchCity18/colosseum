/** "1 chapter" / "2 chapters" — count with the correctly pluralised noun. */
export function countLabel(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}
