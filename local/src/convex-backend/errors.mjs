/** Cache failures carry a stable `code` (listed in the README) so the CLI can explain them. */
export class ConvexBackendCacheError extends Error {
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "ConvexBackendCacheError";
    this.code = code;
  }
}

/** Lifecycle (start, readiness, stop) failures carry a stable `code` listed in the README. */
export class ConvexBackendLifecycleError extends Error {
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "ConvexBackendLifecycleError";
    this.code = code;
  }
}

/** Local install failures (init and start, ILL-1632) carry a stable `code` listed in the README. */
export class LocalInstallError extends Error {
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "LocalInstallError";
    this.code = code;
  }
}
