// What a model could read out of a prompt text: NFKC-folded, invisible characters removed, lower
// case. Tests use it to count the tags a reader would see after escaping (design 7.5).
export function skeletonOf(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}\uFE00-\uFE0F]/gu, '')
    .toLowerCase();
}
