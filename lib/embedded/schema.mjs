import { WorkbenchError } from '../service-utils.mjs';

export const num = (minimum, maximum, description) => ({type:'number', minimum, maximum, description});
export const int = (minimum, maximum, description) => ({type:'integer', minimum, maximum, description});
export const str = (maxLength, description) => ({type:'string', minLength:1, maxLength, description});
export const enumeration = (...values) => ({type:'string', enum:values});
export const layerId = int(1, 2147483647, 'Photoshop 返回的图层 ID');
export const defineTool = (name, description, properties, required = []) => ({
  name, description, inputSchema:{type:'object', properties, required, additionalProperties:false}
});

export function validateValue(schema, value, field = 'arguments') {
  function invalid() { throw new WorkbenchError(400, 'Photoshop 增强工具参数无效：' + field); }
  if (schema.enum && !schema.enum.includes(value)) invalid();
  switch (schema.type) {
    case 'integer':
    case 'number':
      if (!Number.isFinite(value) || schema.type === 'integer' && !Number.isSafeInteger(value) ||
          value < schema.minimum || value > schema.maximum) invalid();
      break;
    case 'boolean':
      if (typeof value !== 'boolean') invalid();
      break;
    case 'string':
      if (typeof value !== 'string' || value.trim().length < (schema.minLength ?? 0) ||
          value.length > (schema.maxLength ?? 16000) || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value) ||
          schema.pattern && !new RegExp(schema.pattern).test(value)) invalid();
      break;
    case 'array':
      if (!Array.isArray(value) || value.length < schema.minItems || value.length > schema.maxItems) invalid();
      for (const [index, item] of value.entries()) validateValue(schema.items, item, field + '[' + index + ']');
      break;
    case 'object':
      if (!value || typeof value !== 'object' || Array.isArray(value) ||
          ![null, Object.prototype].includes(Object.getPrototypeOf(value)) ||
          (schema.required ?? []).some(key => !Object.hasOwn(value, key))) invalid();
      for (const [key, item] of Object.entries(value)) {
        if (!Object.hasOwn(schema.properties, key)) invalid();
        validateValue(schema.properties[key], item, field + '.' + key);
      }
      break;
    default: invalid();
  }
}
