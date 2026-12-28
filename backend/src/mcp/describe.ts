/**
 * A short, readable form of a route's Zod schema. It reads `_def` rather than using instanceof, because the
 * shared package carries its own copy of zod.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
export function describeSchema(schema: any, depth = 0): unknown {
  const def = schema?._def;
  if (!def || depth > 6) return 'value';
  switch (def.typeName as string) {
    case 'ZodObject': {
      const shape = typeof def.shape === 'function' ? def.shape() : def.shape;
      return Object.fromEntries(Object.entries(shape).map(([k, v]: [string, any]) => [v?.isOptional?.() ? `${k}?` : k, describeSchema(v, depth + 1)]));
    }
    case 'ZodOptional':
    case 'ZodDefault':
    case 'ZodCatch':
    case 'ZodReadonly':
      return describeSchema(def.innerType, depth);
    case 'ZodNullable': {
      const inner = describeSchema(def.innerType, depth);
      return typeof inner === 'string' ? `${inner} or null` : inner;
    }
    case 'ZodEffects':
      return describeSchema(def.schema, depth);
    case 'ZodPipeline':
      return describeSchema(def.in, depth);
    case 'ZodBranded':
      return describeSchema(def.type, depth);
    case 'ZodLazy':
      return describeSchema(def.getter(), depth + 1);
    case 'ZodArray':
      return [describeSchema(def.type, depth + 1)];
    case 'ZodEnum':
      return `one of: ${def.values.join(' | ')}`;
    case 'ZodNativeEnum':
      return `one of: ${Object.values(def.values).join(' | ')}`;
    case 'ZodLiteral':
      return `exactly ${JSON.stringify(def.value)}`;
    case 'ZodUnion':
    case 'ZodDiscriminatedUnion':
      return { anyOf: [...def.options].map((o: unknown) => describeSchema(o, depth + 1)) };
    case 'ZodRecord':
      return { '<key>': describeSchema(def.valueType, depth + 1) };
    case 'ZodString': {
      const kinds = (def.checks ?? []).map((c: { kind: string }) => c.kind).filter((k: string) => ['uuid', 'email', 'datetime', 'date', 'url'].includes(k));
      return kinds.length ? `string (${kinds.join(', ')})` : 'string';
    }
    case 'ZodNumber':
      return 'number';
    case 'ZodBoolean':
      return 'boolean';
    case 'ZodDate':
      return 'date';
    default:
      return 'value';
  }
}
