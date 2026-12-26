/** Numbers given while the server was away start here, far above real ones, so a later look can tell them apart. */
export const FIRST_TEMPORARY = 9_000_000;
const REF = /\b[TMHBFK][1-9]\d{6,}\b/g;

export type IdMap = Record<string, string>;
export const remap = (value: string, map: IdMap): string => value.replace(REF, (ref) => Object.hasOwn(map, ref) ? map[ref] : ref);
/** The temporary numbers in a text. */
export const temporaries = (value: string): string[] => (value.match(REF) ?? []).filter((ref) => Number(ref.slice(1)) >= FIRST_TEMPORARY);
/** An argument that is nothing but numbers of things the server never got. In running text such a number may stay. */
export const unresolved = (value: string): string | undefined =>
  value.split(',').every((part) => /^[TMHBFK][1-9]\d{6,}$/.test(part)) ? value.split(',').find((part) => Number(part.slice(1)) >= FIRST_TEMPORARY) : undefined;
