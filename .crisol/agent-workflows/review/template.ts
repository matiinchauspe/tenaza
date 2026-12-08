const TASK_VARIABLE = "{{task}}";
const PLACEHOLDER = /\{\{[^{}]*\}\}/g;

/**
 * Crisol's own `--prompt` refuses the same Templates; this script fills `{{task}}` itself, so it
 * has to refuse them too, before any Run starts.
 */
export function fillTemplate(template: string, task: string): string {
  const others = [...new Set(template.match(PLACEHOLDER) ?? [])].filter((p) => p !== TASK_VARIABLE);
  if (others.length > 0) {
    throw new Error(`the Template uses ${others.join(", ")}; ${TASK_VARIABLE} is the only variable it may use`);
  }
  if (!template.includes(TASK_VARIABLE)) {
    throw new Error(`the Template has no ${TASK_VARIABLE}, so the Task would never reach the agent`);
  }
  return template.split(TASK_VARIABLE).join(task);
}
