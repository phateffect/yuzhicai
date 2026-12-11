export class YuzhicaiError extends Error {
  constructor(message: string, readonly exitCode = 1, readonly fix = "Inspect the configuration and command output.") {
    super(message);
    this.name = new.target.name;
  }
}

/** A configuration that fails validation: report the field and exit with the usage code. */
export class ConfigurationError extends YuzhicaiError {
  constructor(message: string, fix = "Fix the reported configuration field and retry.") {
    super(message, 2, fix);
  }
}

export class UnsupportedCapabilityError extends YuzhicaiError {
  constructor(message: string, fix = "Choose a backend that documents and verifies this capability.") {
    super(message, 3, fix);
  }
}

export class ProviderError extends YuzhicaiError {
  constructor(message: string, fix = "Check backend connectivity, template availability and provider logs.") {
    super(message, 4, fix);
  }
}
