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

export function extractJson(text) {
  if (typeof text !== 'string') return null;
  let s = text.trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1].trim();
  try { return JSON.parse(s); } catch { /* fall through */ }
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(s.slice(start, end + 1)); } catch { /* not JSON */ }
  }
  return null;
}