import type { EnumDef } from "@nebuladb/shared";

/** A type name as two spellings of it compare: without schema, quotes, array brackets or case. */
function typeKey(type: string): string {
  const bare = type.trim().replace(/(\[\])+$/, "");
  return (bare.split(".").pop() ?? bare).replace(/["`]/g, "").toLowerCase();
}

/** Finds the enum a column type names, if it names one. */
export function createEnumLookup(enums: readonly EnumDef[]): (type: string) => EnumDef | undefined {
  const byKey = new Map(enums.map((enumDef) => [typeKey(enumDef.name), enumDef]));
  return (type) => (byKey.size === 0 ? undefined : byKey.get(typeKey(type)));
}
