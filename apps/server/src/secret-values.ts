import type { ApiContext } from "./api.ts";

/**
 * Every secret value of the project in the given scopes (null is the project scope; ADR 0044, ADR 0061 decision 4). Each
 * scope is resolved on its own, so a project value an environment overrides is found too; one `secret.resolve` audit row
 * per scope that holds secrets, none without. Used by the load-summary and security-findings imports.
 */
// shortcut: RunManager.redactUrls and routes-browser.ts keep their own one-environment loops; move them here when touched.
export function secretValues(c: ApiContext, projectId: string, scopes: Array<string | null>): string[] {
  const secrets = c.vault.list(projectId);
  const values: string[] = [];
  for (const scope of scopes) {
    const names = [...new Set(secrets.filter((secret) => secret.environmentId === scope).map((secret) => secret.name))];
    if (names.length) for (const secret of c.vault.resolve(projectId, scope, names).values()) values.push(secret.value);
  }
  return values;
}
