/**
 * The namespace of the error codes this library declares. A code the library raises is `${ERROR_NAMESPACE}.<code>`,
 * such as `vue-forms.required`. A namespace is one or more `.`-joined segments of `[a-z0-9]+(-[a-z0-9]+)*`, and a
 * full code splits at its last `.`, so errors of several libraries reach one renderer distinguishable by code alone.
 * A code the application passes in is stored as given: the library neither prefixes nor checks it.
 */
export const ERROR_NAMESPACE = 'vue-forms';

/** The full code of `code`, an error code this library declares. */
export function namespaced(code: string): string {
  return `${ERROR_NAMESPACE}.${code}`;
}
