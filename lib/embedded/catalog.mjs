import { geometryTools } from './geometry.mjs';
import { retouchTools } from './retouch.mjs';
import { typeTools } from './type.mjs';
import { validateValue } from './schema.mjs';
import { WorkbenchError } from '../service-utils.mjs';

const families = {type:typeTools, geometry:geometryTools, retouch:retouchTools};
export const embeddedTools = Object.values(families).flat();
const byName = new Map(Object.entries(families).flatMap(([family, tools]) =>
  tools.map(tool => [tool.name, {family, tool}])));
export const embeddedFamily = name => byName.get(name)?.family;
export const bundledPhotoshopMcpAvailable = major => major === 27;

export function validateEmbeddedStep(step, major) {
  const entry = byName.get(step?.name);
  if (!entry || !bundledPhotoshopMcpAvailable(major)) throw new WorkbenchError(400, '当前宿主不支持这项内置 Photoshop 工具。');
  validateValue(entry.tool.inputSchema, step.arguments);
  return {name:step.name, arguments:step.arguments, family:entry.family};
}
