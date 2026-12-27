/**
 * ILL-360: the backend refuses a write that would overwrite a stored secret
 * with a redaction placeholder unless the body sets `allowRedactedContent:
 * true`. The flag is forwarded only when it is true; a false or missing flag
 * is stripped so the request body never carries it.
 */
export function buildWriteRequestBody<T extends Record<string, unknown>>(
  args: T & { allowRedactedContent?: boolean },
): Omit<T, "allowRedactedContent"> & { allowRedactedContent?: true } {
  const { allowRedactedContent, ...rest } = args;
  return allowRedactedContent === true ? { ...rest, allowRedactedContent: true } : rest;
}
