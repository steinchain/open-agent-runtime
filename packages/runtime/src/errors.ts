/** A problem the runtime found: a missing definition, a missing key, a thread in the wrong state. */
export class RuntimeError extends Error {
  readonly code: string;

  constructor(code: string, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'RuntimeError';
    this.code = code;
  }
}

/**
 * Something an agent asked for that is not in this version of the format. It
 * is thrown at the moment the agent uses it, with its name, so that nothing
 * is skipped quietly.
 */
export class UnsupportedFeatureError extends RuntimeError {
  readonly feature: string;

  constructor(feature: string, detail?: string) {
    super(
      'unsupported_feature',
      `This runtime does not support ${feature} yet.${detail ? ` ${detail}` : ''}`,
    );
    this.name = 'UnsupportedFeatureError';
    this.feature = feature;
  }
}
