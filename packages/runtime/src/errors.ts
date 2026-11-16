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
 * A part of the Standard Agent Specification this runtime does not implement
 * yet. It is thrown at the moment an agent uses that part, with its name, so
 * that nothing is skipped quietly.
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
