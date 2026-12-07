export interface DeploymentCredentials {
  mcpAccessToken: string;
  sessionSyncToken: string;
  sessionEncryptionKey: string;
  previousSessionEncryptionKey?: string;
  previousMcpAccessToken?: string;
  previousSessionSyncToken?: string;
  previousTokensExpireAt?: number;
}

export interface CredentialBackend {
  readonly name: string;
  read(profile: string): Promise<DeploymentCredentials | null>;
  write(profile: string, credentials: DeploymentCredentials): Promise<void>;
  delete(profile: string): Promise<void>;
  /** Optional fast existence check so read() can skip deleting an absent fallback file. */
  exists?(profile: string): boolean;
}

export class CredentialBackendUnavailableError extends Error {
  constructor(backend: string, cause?: unknown) {
    super(`Credential backend ${backend} is unavailable`, { cause });
    this.name = "CredentialBackendUnavailableError";
  }
}

export class SafeCredentialStore {
  constructor(
    private readonly preferred: CredentialBackend,
    private readonly fallback: CredentialBackend,
    private readonly protectedOnly = false,
  ) {}

  async read(profile: string): Promise<DeploymentCredentials | null> {
    let preferredValue: DeploymentCredentials | null;
    try {
      preferredValue = await this.preferred.read(profile);
    } catch (error) {
      if (!isUnavailable(error)) {
        throw error;
      }
      if (this.protectedOnly) throw error;
      return this.fallback.read(profile);
    }

    if (preferredValue) {
      if (this.protectedOnly && (this.fallback.exists ? this.fallback.exists(profile) : true)) {
        await this.fallback.delete(profile);
      }
      return preferredValue;
    }
    const legacy = await this.fallback.read(profile);
    if (legacy && this.protectedOnly) {
      await this.preferred.write(profile, legacy);
      if (JSON.stringify(await this.preferred.read(profile)) !== JSON.stringify(legacy)) throw new Error("Credential migration could not be verified.");
      await this.fallback.delete(profile);
    }
    return legacy;
  }

  async write(profile: string, credentials: DeploymentCredentials): Promise<void> {
    try {
      await this.preferred.write(profile, credentials);
    } catch (error) {
      if (!isUnavailable(error)) {
        throw error;
      }
      if (this.protectedOnly) throw error;
      await this.fallback.write(profile, credentials);
      return;
    }

    try {
      await this.fallback.delete(profile);
    } catch (error) {
      if (!isUnavailable(error)) {
        throw error;
      }
    }
  }

  async delete(profile: string): Promise<void> {
    const failures: unknown[] = [];
    for (const backend of [this.preferred, this.fallback]) {
      try {
        await backend.delete(profile);
      } catch (error) {
        if (!isUnavailable(error)) {
          failures.push(error);
        }
      }
    }
    if (failures.length) {
      throw new AggregateError(failures, `Could not delete credentials for profile ${profile}`);
    }
  }
}

export function rotateCredentials(
  current: DeploymentCredentials,
  createToken: () => string,
): DeploymentCredentials {
  return {
    mcpAccessToken: createToken(),
    sessionSyncToken: createToken(),
    sessionEncryptionKey: current.sessionEncryptionKey,
    ...(current.previousSessionEncryptionKey ? { previousSessionEncryptionKey: current.previousSessionEncryptionKey } : {}),
  };
}

export function createDeploymentCredentials(createToken: () => string): DeploymentCredentials {
  return {
    mcpAccessToken: createToken(),
    sessionSyncToken: createToken(),
    sessionEncryptionKey: createToken(),
  };
}

function isUnavailable(error: unknown): error is CredentialBackendUnavailableError {
  return error instanceof CredentialBackendUnavailableError;
}

/**
 * Read credentials for a read-only report. `SafeCredentialStore` refuses to fall back to an
 * unprotected file when the OS keychain will not open, which is right for deploy and login but
 * wrong for a status screen: there, an unopenable keychain is a fact to print, not a crash.
 */
export async function readCredentialsForReport(
  read: () => Promise<DeploymentCredentials | null>,
): Promise<{ value: DeploymentCredentials | null; available: boolean }> {
  try {
    return { value: await read(), available: true };
  } catch (error) {
    if (!isUnavailable(error)) throw error;
    return { value: null, available: false };
  }
}
