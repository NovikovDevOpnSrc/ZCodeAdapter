// Minimal JSON Schema subset validator (type, properties, required, items, enum).
// No dependencies. Returns the first error string, or null when valid.

function typeOk(v, t) {
  switch (t) {
    case 'object': return v !== null && typeof v === 'object' && !Array.isArray(v);
    case 'array': return Array.isArray(v);
    case 'string': return typeof v === 'string';
    case 'number': return typeof v === 'number' && Number.isFinite(v);
    case 'integer': return Number.isInteger(v);
    case 'boolean': return typeof v === 'boolean';
    case 'null': return v === null;
    default: return true;
  }
}

function jsType(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

export function validateSchema(value, schema, path = '$') {
  if (!schema || typeof schema !== 'object') return null;
  if (Array.isArray(schema.enum) && !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) {
    return `${path}: value not in enum [${schema.enum.map((e) => JSON.stringify(e)).join(', ')}]`;
  }
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => typeOk(value, t))) {
      return `${path}: expected type ${types.join('|')}, got ${jsType(value)}`;
    }
  }
  if (typeOk(value, 'object')) {
    for (const req of schema.required || []) {
      if (!(req in value)) return `${path}: missing required property '${req}'`;
    }
    for (const [k, sub] of Object.entries(schema.properties || {})) {
      if (k in value) {
        const err = validateSchema(value[k], sub, `${path}.${k}`);
        if (err) return err;
      }
    }
  }
  if (typeOk(value, 'array') && schema.items) {
    for (let i = 0; i < value.length; i++) {
      const err = validateSchema(value[i], schema.items, `${path}[${i}]`);
      if (err) return err;
    }
  }
  return null;
}

const ALLOWED_KEYWORDS = new Set(['type', 'properties', 'required', 'items', 'enum', 'title', 'description']);
const ALLOWED_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);

// Acceptance-time check: reject unsupported keywords / unknown types / boolean
// schemas so the caller knows the constraint is actually enforced.
export function checkSchema(schema, path = '$') {
  if (typeof schema === 'boolean') return `${path}: schema must be an object (boolean schemas are not supported)`;
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return `${path}: schema must be an object`;
  for (const k of Object.keys(schema)) {
    if (!ALLOWED_KEYWORDS.has(k)) return `${path}: unsupported keyword '${k}'`;
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    for (const t of types) {
      if (!ALLOWED_TYPES.has(t)) return `${path}: unknown type '${t}'`;
    }
  }
  if (schema.properties !== undefined) {
    if (typeof schema.properties !== 'object' || Array.isArray(schema.properties)) return `${path}.properties: must be an object`;
    for (const [k, sub] of Object.entries(schema.properties)) {
      const err = checkSchema(sub, `${path}.properties.${k}`);
      if (err) return err;
    }
  }
  if (schema.items !== undefined) {
    const err = checkSchema(schema.items, `${path}.items`);
    if (err) return err;
  }
  if (schema.required !== undefined && !Array.isArray(schema.required)) return `${path}.required: must be an array`;
  if (schema.enum !== undefined && !Array.isArray(schema.enum)) return `${path}.enum: must be an array`;
  return null;
}

export function extractJson(text) {
  if (typeof text !== 'string') return null;
  let s = text.trim();
  const fences = [...s.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  if (fences.length) s = fences[fences.length - 1][1].trim();
  try { return JSON.parse(s); } catch { /* fall through */ }
  for (const [o, c] of [['{', '}'], ['[', ']']]) {
    const start = s.indexOf(o);
    const end = s.lastIndexOf(c);
    if (start >= 0 && end > start) {
      try { return JSON.parse(s.slice(start, end + 1)); } catch { /* not JSON */ }
    }
  }
  return null;
}