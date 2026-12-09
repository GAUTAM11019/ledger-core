type JsonValue =
  | null
  | boolean
  | string
  | number
  | bigint
  | JsonValue[]
  | { [key: string]: JsonValue };

// Node 20 has no native BigInt JSON support. Emit exact integer tokens without
// converting to Number or using sentinel replacement that could alter strings.
export function stringifyExactJson(value: JsonValue): string {
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value))
    return '[' + value.map(stringifyExactJson).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    return (
      '{' +
      Object.entries(value)
        .map(
          ([key, entry]) =>
            JSON.stringify(key) + ':' + stringifyExactJson(entry),
        )
        .join(',') +
      '}'
    );
  }
  return JSON.stringify(value);
}
