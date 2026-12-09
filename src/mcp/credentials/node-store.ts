import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, win32 as windowsPath } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  CredentialBackendUnavailableError,
  SafeCredentialStore,
  type CredentialBackend,
  type DeploymentCredentials,
} from "./store.js";

const SERVICE = "moodle-cli-mcp";
const SERVICE_V2 = "moodle-cli-mcp-v2";
const SECURITY_BIN = "/usr/bin/security";
const MACOS_KEYCHAIN_SCRIPT = `
ObjC.import("Foundation")
ObjC.import("Security")

function main() {
  const input = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile
  const text = $.NSString.alloc.initWithDataEncoding(input, $.NSUTF8StringEncoding)
  const payload = JSON.parse(ObjC.unwrap(text))
  const keys = {
    class: "class",
    genericPassword: "genp",
    service: "svce",
    account: "acct",
    valueData: "v_Data",
    returnData: "r_Data",
  }
  const query = $.NSMutableDictionary.alloc.init
  query.setObjectForKey(keys.genericPassword, keys.class)
  query.setObjectForKey(payload.service, keys.service)
  query.setObjectForKey(payload.profile, keys.account)

  if (payload.operation === "read") {
    query.setObjectForKey(true, keys.returnData)
    const result = $()
    const status = Number($.SecItemCopyMatching(query, result))
    if (status === -25300) return
    if (status !== 0) throw new Error("Keychain read failed: " + status)
    if (Number(result.length) === 0) {
      $.NSFileHandle.fileHandleWithStandardOutput.writeData($("\\n").dataUsingEncoding($.NSUTF8StringEncoding))
      return
    }
    $.NSFileHandle.fileHandleWithStandardOutput.writeData(result)
    return
  }

  if (payload.operation === "write") {
    const value = $(payload.credentials).dataUsingEncoding($.NSUTF8StringEncoding)
    const attributes = $.NSMutableDictionary.alloc.init
    attributes.setObjectForKey(value, keys.valueData)
    let status = Number($.SecItemUpdate(query, attributes))
    if (status === -25300) {
      query.setObjectForKey(value, keys.valueData)
      status = Number($.SecItemAdd(query, null))
    }
    if (status !== 0) throw new Error("Keychain write failed: " + status)
    return
  }

  if (payload.operation === "delete") {
    const status = Number($.SecItemDelete(query))
    if (status !== 0 && status !== -25300) throw new Error("Keychain delete failed: " + status)
    return
  }

  throw new Error("Unsupported Keychain operation")
}

main()
`;
const WINDOWS_CREDENTIAL_READ = `
$ErrorActionPreference = "Stop"
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
$payload = [Console]::In.ReadToEnd() | ConvertFrom-Json
[void][Windows.Security.Credentials.PasswordVault,Windows.Security.Credentials,ContentType=WindowsRuntime]
$vault = New-Object -TypeName Windows.Security.Credentials.PasswordVault
$credential = $vault.RetrieveAll() | Where-Object { $_.Resource -eq $payload.service -and $_.UserName -eq $payload.profile } | Select-Object -First 1
if ($null -eq $credential) { exit 0 }
[void]$credential.RetrievePassword()
[Console]::Out.Write($credential.Password)
`;
const WINDOWS_CREDENTIAL_WRITE = `
$ErrorActionPreference = "Stop"
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
$payload = [Console]::In.ReadToEnd() | ConvertFrom-Json
[void][Windows.Security.Credentials.PasswordVault,Windows.Security.Credentials,ContentType=WindowsRuntime]
[void][Windows.Security.Credentials.PasswordCredential,Windows.Security.Credentials,ContentType=WindowsRuntime]
$vault = New-Object -TypeName Windows.Security.Credentials.PasswordVault
$existing = $vault.RetrieveAll() | Where-Object { $_.Resource -eq $payload.service -and $_.UserName -eq $payload.profile } | Select-Object -First 1
if ($null -ne $existing) { $vault.Remove($existing) }
$credential = New-Object -TypeName Windows.Security.Credentials.PasswordCredential -ArgumentList @($payload.service, $payload.profile, $payload.credentials)
$vault.Add($credential)
`;
const WINDOWS_CREDENTIAL_DELETE = `
$ErrorActionPreference = "Stop"
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
$payload = [Console]::In.ReadToEnd() | ConvertFrom-Json
[void][Windows.Security.Credentials.PasswordVault,Windows.Security.Credentials,ContentType=WindowsRuntime]
$vault = New-Object -TypeName Windows.Security.Credentials.PasswordVault
$credential = $vault.RetrieveAll() | Where-Object { $_.Resource -eq $payload.service -and $_.UserName -eq $payload.profile } | Select-Object -First 1
if ($null -ne $credential) { $vault.Remove($credential) }
`;
const WINDOWS_DPAPI_READ = `
$ErrorActionPreference = "Stop"
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
$payload = [Console]::In.ReadToEnd() | ConvertFrom-Json
Add-Type -AssemblyName System.Security
if (-not [IO.File]::Exists($payload.path)) { exit 0 }
$protected = [Convert]::FromBase64String([IO.File]::ReadAllText($payload.path))
$plaintext = [System.Security.Cryptography.ProtectedData]::Unprotect($protected, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
try {
  [Console]::Out.Write([Text.Encoding]::UTF8.GetString($plaintext))
} finally {
  [Array]::Clear($plaintext, 0, $plaintext.Length)
}
`;
const WINDOWS_DPAPI_WRITE = `
$ErrorActionPreference = "Stop"
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
$payload = [Console]::In.ReadToEnd() | ConvertFrom-Json
Add-Type -AssemblyName System.Security
$plaintext = [Text.Encoding]::UTF8.GetBytes($payload.credentials)
$temporary = $payload.path + "." + $PID + ".tmp"
try {
  $protected = [System.Security.Cryptography.ProtectedData]::Protect($plaintext, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
  [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($payload.path)) | Out-Null
  [IO.File]::WriteAllText($temporary, [Convert]::ToBase64String($protected))
  Move-Item -LiteralPath $temporary -Destination $payload.path -Force
} finally {
  [Array]::Clear($plaintext, 0, $plaintext.Length)
  if ([IO.File]::Exists($temporary)) { Remove-Item -LiteralPath $temporary -Force }
}
`;
const WINDOWS_DPAPI_DELETE = `
$ErrorActionPreference = "Stop"
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
$payload = [Console]::In.ReadToEnd() | ConvertFrom-Json
if ([IO.File]::Exists($payload.path)) { Remove-Item -LiteralPath $payload.path -Force }
`;

export interface CredentialCommandRunner {
  run(command: string, args: string[], input?: string): Promise<{ stdout: string }>;
}

export class NodeCredentialCommandRunner implements CredentialCommandRunner {
  async run(command: string, args: string[], input?: string): Promise<{ stdout: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      let stdout = "";
      let stderr = "";
      child.stdout?.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
      child.stderr?.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code === 0) {
          resolve({ stdout });
          return;
        }
        const error = new Error(`Credential command failed: ${command}`) as Error & { code: number | null; stderr: string };
        error.code = code;
        error.stderr = stderr;
        reject(error);
      });
      if (input !== undefined) {
        child.stdin?.end(input);
      }
    });
  }
}

// In-process memoization for real Keychain reads/writes within a single CLI run.
// Skipped when a custom runner is injected (tests) so mock invocations stay deterministic.
const macosKeychainMemo = new Map<string, DeploymentCredentials | null>();

export class MacOSKeychainCredentialBackend implements CredentialBackend {
  readonly name = "macOS Login Keychain";
  private readonly runner: CredentialCommandRunner;
  private readonly memoize: boolean;

  constructor(runner?: CredentialCommandRunner) {
    this.memoize = runner === undefined;
    this.runner = runner ?? new NodeCredentialCommandRunner();
  }

  async read(profile: string): Promise<DeploymentCredentials | null> {
    if (this.memoize && macosKeychainMemo.has(profile)) {
      return macosKeychainMemo.get(profile) ?? null;
    }
    try {
      const result = await this.runner.run(
        "osascript",
        ["-l", "JavaScript", "-e", MACOS_KEYCHAIN_SCRIPT],
        macosKeychainInput("read", profile),
      );
      const value = result.stdout.trim();
      if (value) {
        const parsed = parseCredentials(value);
        if (this.memoize) macosKeychainMemo.set(profile, parsed);
        return parsed;
      }
      // Empty stdout ("") means SecItemCopyMatching returned -25300 (not found); only whitespace
      // stdout ("\n") indicates an empty legacy alpha.2 entry that needs cleanup.
      if (result.stdout.length > 0) {
        await this.deleteEmptyLegacyEntry(profile);
      }
      if (this.memoize) macosKeychainMemo.set(profile, null);
      return null;
    } catch (error) {
      if (commandNotFound(error)) {
        throw new CredentialBackendUnavailableError(this.name, error);
      }
      throw error;
    }
  }

  async write(profile: string, credentials: DeploymentCredentials): Promise<void> {
    try {
      await this.runner.run(
        "osascript",
        ["-l", "JavaScript", "-e", MACOS_KEYCHAIN_SCRIPT],
        macosKeychainInput("write", profile, credentials),
      );
      if (this.memoize) macosKeychainMemo.set(profile, credentials);
    } catch (error) {
      if (commandNotFound(error)) {
        throw new CredentialBackendUnavailableError(this.name, error);
      }
      throw error;
    }
  }

  async delete(profile: string): Promise<void> {
    try {
      await this.runner.run(
        "osascript",
        ["-l", "JavaScript", "-e", MACOS_KEYCHAIN_SCRIPT],
        macosKeychainInput("delete", profile),
      );
      if (this.memoize) macosKeychainMemo.set(profile, null);
    } catch (error) {
      if (commandNotFound(error)) {
        throw new CredentialBackendUnavailableError(this.name, error);
      }
      throw error;
    }
  }

  private async deleteEmptyLegacyEntry(profile: string): Promise<void> {
    try {
      await this.runner.run("security", ["delete-generic-password", "-s", SERVICE, "-a", profile]);
    } catch (error) {
      if (commandNotFound(error) || commandExitCode(error) === 44) {
        return;
      }
      throw error;
    }
  }
}

const macosKeychainV2Memo = new Map<string, DeploymentCredentials | null>();

// Fast macOS Keychain backend using /usr/bin/security on a versioned service name
// (`moodle-cli-mcp-v2`) to avoid osascript's ~80-150ms JXA startup tax without
// hitting macOS ACL prompts on legacy osascript-written entries. On first v2 miss,
// transparently reads and migrates any existing legacy entry once.
export class MacOSKeychainV2CredentialBackend implements CredentialBackend {
  readonly name = "macOS Login Keychain";
  private readonly runner: CredentialCommandRunner;
  private readonly legacy: MacOSKeychainCredentialBackend;
  private readonly memoize: boolean;

  constructor(runner?: CredentialCommandRunner) {
    this.memoize = runner === undefined;
    this.runner = runner ?? new NodeCredentialCommandRunner();
    this.legacy = new MacOSKeychainCredentialBackend(runner);
  }

  async read(profile: string): Promise<DeploymentCredentials | null> {
    validateProfile(profile);
    if (this.memoize && macosKeychainV2Memo.has(profile)) {
      return macosKeychainV2Memo.get(profile) ?? null;
    }
    const v2 = await this.readV2(profile);
    if (v2) {
      if (this.memoize) macosKeychainV2Memo.set(profile, v2);
      return v2;
    }
    // Avoid spawning osascript repeatedly when this profile was already seen missing in-process.
    if (this.memoize && macosKeychainMemo.get(profile) === null) {
      macosKeychainV2Memo.set(profile, null);
      return null;
    }
    const migrated = await this.legacy.read(profile);
    if (migrated) {
      let inserted = false;
      let duplicate = false;
      try {
        // Migration is strictly insert-only (no -U) so it never overwrites a concurrent newer v2 write.
        await this.writeV2(profile, migrated, { update: false });
        inserted = true;
      } catch (error) {
        if (commandExitCode(error) === 45) {
          duplicate = true;
        }
      }
      if (inserted || duplicate) {
        const storedV2 = await this.readV2(profile).catch(() => null);
        if (storedV2) {
          // Only remove legacy v1 after confirming v2 holds the exact migrated payload.
          if (credentialsEqual(storedV2, migrated)) {
            await this.legacy.delete(profile).catch(() => undefined);
            if (this.memoize) macosKeychainMemo.delete(profile);
          }
          if (this.memoize) macosKeychainV2Memo.set(profile, storedV2);
          return storedV2;
        }
      }
      if (this.memoize) macosKeychainV2Memo.set(profile, migrated);
      return migrated;
    }
    if (this.memoize) macosKeychainV2Memo.set(profile, null);
    return null;
  }

  async write(profile: string, credentials: DeploymentCredentials): Promise<void> {
    validateProfile(profile);
    await this.writeV2(profile, credentials, { update: true });
    // Clean up any stale legacy v1 entry best-effort so future reads never resurrect old data.
    await this.legacy.delete(profile).catch(() => undefined);
    if (this.memoize) {
      macosKeychainMemo.delete(profile);
      macosKeychainV2Memo.set(profile, credentials);
    }
  }

  async delete(profile: string): Promise<void> {
    validateProfile(profile);
    // Delete legacy v1 BEFORE v2 so a failed v1 deletion can never leave v2 gone
    // while stale v1 survives to auto-migrate back on the next read.
    try {
      await this.legacy.delete(profile);
    } catch (error) {
      if (!(error instanceof CredentialBackendUnavailableError)) {
        throw error;
      }
    }
    if (this.memoize) {
      macosKeychainMemo.delete(profile);
    }
    try {
      await this.runner.run(SECURITY_BIN, ["delete-generic-password", "-s", SERVICE_V2, "-a", profile]);
    } catch (error) {
      if (commandNotFound(error)) {
        throw new CredentialBackendUnavailableError(this.name, error);
      }
      if (commandExitCode(error) !== 44) {
        throw error;
      }
    }
    if (this.memoize) {
      macosKeychainV2Memo.delete(profile);
    }
  }

  private async readV2(profile: string): Promise<DeploymentCredentials | null> {
    try {
      const result = await this.runner.run(SECURITY_BIN, [
        "find-generic-password",
        "-s",
        SERVICE_V2,
        "-a",
        profile,
        "-w",
      ]);
      const raw = result.stdout.trim();
      if (!raw) return null;
      const decoded = raw.startsWith("b64:")
        ? Buffer.from(raw.slice(4), "base64url").toString("utf8")
        : raw.startsWith("{")
          ? raw
          : Buffer.from(raw, "hex").toString("utf8");
      return parseCredentials(decoded);
    } catch (error) {
      if (commandNotFound(error)) {
        throw new CredentialBackendUnavailableError(this.name, error);
      }
      if (commandExitCode(error) === 44) {
        return null;
      }
      throw error;
    }
  }

  private async writeV2(
    profile: string,
    credentials: DeploymentCredentials,
    options: { update?: boolean } = { update: true },
  ): Promise<void> {
    // Encode as pure-ASCII base64url and pass exclusively over stdin (`security -i`) so no
    // secret ever appears in argv and no quoting/UTF-8 issues arise with `security -i`.
    const encoded = `b64:${Buffer.from(JSON.stringify(credentials), "utf8").toString("base64url")}`;
    const updateFlag = options.update ? "-U " : "";
    const input = `add-generic-password ${updateFlag}-s ${SERVICE_V2} -a ${profile} -w ${encoded}\n`;
    try {
      await this.runner.run(SECURITY_BIN, ["-i"], input);
    } catch (error) {
      if (commandNotFound(error)) {
        throw new CredentialBackendUnavailableError(this.name, error);
      }
      throw error;
    }
  }
}

function credentialsEqual(left: DeploymentCredentials, right: DeploymentCredentials): boolean {
  return isDeepStrictEqual(left, right);
}

export class LinuxSecretServiceCredentialBackend implements CredentialBackend {
  readonly name = "Linux Secret Service";

  constructor(private readonly runner: CredentialCommandRunner = new NodeCredentialCommandRunner()) {}

  async read(profile: string): Promise<DeploymentCredentials | null> {
    try {
      const result = await this.runner.run("secret-tool", ["lookup", "service", SERVICE, "profile", profile]);
      return result.stdout.trim() ? parseCredentials(result.stdout.trim()) : null;
    } catch (error) {
      if (commandNotFound(error) || commandExitCode(error) === 1) {
        if (commandNotFound(error)) {
          throw new CredentialBackendUnavailableError(this.name, error);
        }
        return null;
      }
      throw error;
    }
  }

  async write(profile: string, credentials: DeploymentCredentials): Promise<void> {
    try {
      await this.runner.run(
        "secret-tool",
        ["store", "--label", `Moodle MCP (${profile})`, "service", SERVICE, "profile", profile],
        JSON.stringify(credentials),
      );
    } catch (error) {
      if (commandNotFound(error)) {
        throw new CredentialBackendUnavailableError(this.name, error);
      }
      throw error;
    }
  }

  async delete(profile: string): Promise<void> {
    try {
      await this.runner.run("secret-tool", ["clear", "service", SERVICE, "profile", profile]);
    } catch (error) {
      if (commandNotFound(error)) {
        throw new CredentialBackendUnavailableError(this.name, error);
      }
      if (commandExitCode(error) !== 1) {
        throw error;
      }
    }
  }
}

export class WindowsCredentialManagerBackend implements CredentialBackend {
  readonly name = "Windows Credential Manager";

  constructor(private readonly runner: CredentialCommandRunner = new NodeCredentialCommandRunner()) {}

  async read(profile: string): Promise<DeploymentCredentials | null> {
    validateProfile(profile);
    let result: { stdout: string };
    try {
      result = await this.runner.run(
        "powershell.exe",
        powershellArgs(WINDOWS_CREDENTIAL_READ),
        windowsCredentialInput(profile),
      );
    } catch (error) {
      throw new CredentialBackendUnavailableError(this.name, error);
    }
    return result.stdout.trim() ? parseCredentials(result.stdout.trim()) : null;
  }

  async write(profile: string, credentials: DeploymentCredentials): Promise<void> {
    validateProfile(profile);
    try {
      await this.runner.run(
        "powershell.exe",
        powershellArgs(WINDOWS_CREDENTIAL_WRITE),
        windowsCredentialInput(profile, credentials),
      );
    } catch (error) {
      throw new CredentialBackendUnavailableError(this.name, error);
    }
  }

  async delete(profile: string): Promise<void> {
    validateProfile(profile);
    try {
      await this.runner.run(
        "powershell.exe",
        powershellArgs(WINDOWS_CREDENTIAL_DELETE),
        windowsCredentialInput(profile),
      );
    } catch (error) {
      throw new CredentialBackendUnavailableError(this.name, error);
    }
  }
}

export class WindowsDpapiFileCredentialBackend implements CredentialBackend {
  readonly name = "Windows user-protected credential file";

  constructor(
    private readonly baseDirectory: string,
    private readonly runner: CredentialCommandRunner = new NodeCredentialCommandRunner(),
  ) {}

  async read(profile: string): Promise<DeploymentCredentials | null> {
    let result: { stdout: string };
    try {
      result = await this.runner.run(
        "powershell.exe",
        powershellArgs(WINDOWS_DPAPI_READ),
        windowsDpapiInput(this.path(profile)),
      );
    } catch (error) {
      throw new CredentialBackendUnavailableError(this.name, error);
    }
    return result.stdout.trim() ? parseCredentials(result.stdout.trim()) : null;
  }

  async write(profile: string, credentials: DeploymentCredentials): Promise<void> {
    try {
      await this.runner.run(
        "powershell.exe",
        powershellArgs(WINDOWS_DPAPI_WRITE),
        windowsDpapiInput(this.path(profile), credentials),
      );
    } catch (error) {
      throw new CredentialBackendUnavailableError(this.name, error);
    }
  }

  async delete(profile: string): Promise<void> {
    try {
      await this.runner.run(
        "powershell.exe",
        powershellArgs(WINDOWS_DPAPI_DELETE),
        windowsDpapiInput(this.path(profile)),
      );
    } catch (error) {
      throw new CredentialBackendUnavailableError(this.name, error);
    }
  }

  private path(profile: string): string {
    validateProfile(profile);
    return `${this.baseDirectory.replace(/[\\/]+$/u, "")}\\${profile}.bin`;
  }
}

export class UnavailableCredentialBackend implements CredentialBackend {
  readonly name: string;

  constructor(name: string) {
    this.name = name;
  }

  async read(): Promise<DeploymentCredentials | null> {
    throw new CredentialBackendUnavailableError(this.name);
  }

  async write(): Promise<void> {
    throw new CredentialBackendUnavailableError(this.name);
  }

  async delete(): Promise<void> {
    throw new CredentialBackendUnavailableError(this.name);
  }
}

export class PrivateFileCredentialBackend implements CredentialBackend {
  readonly name = "private credential file";

  constructor(private readonly baseDirectory = join(homedir(), ".config", "moodle-cli", "mcp", "credentials")) {}

  async read(profile: string): Promise<DeploymentCredentials | null> {
    const path = this.path(profile);
    try {
      return parseCredentials(await readFile(path, "utf8"));
    } catch (error) {
      if (isMissing(error)) {
        return null;
      }
      throw error;
    }
  }

  async write(profile: string, credentials: DeploymentCredentials): Promise<void> {
    const path = this.path(profile);
    const temporary = `${path}.${process.pid}.tmp`;
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await chmod(dirname(path), 0o700);
    await writeFile(temporary, `${JSON.stringify(credentials)}\n`, { encoding: "utf8", mode: 0o600 });
    await chmod(temporary, 0o600);
    await rename(temporary, path);
    await chmod(path, 0o600);
  }

  exists(profile: string): boolean {
    return existsSync(this.path(profile));
  }

  async delete(profile: string): Promise<void> {
    const file = this.path(profile);
    if (!existsSync(file)) return;
    await rm(file, { force: true });
  }

  private path(profile: string): string {
    validateProfile(profile);
    return join(this.baseDirectory, `${profile}.json`);
  }
}

export function createDefaultCredentialStore(options: {
  platform?: NodeJS.Platform;
  homeDirectory?: string;
  runner?: CredentialCommandRunner;
} = {}): SafeCredentialStore {
  const platform = options.platform ?? process.platform;
  const preferred: CredentialBackend = platform === "darwin"
    ? new MacOSKeychainV2CredentialBackend(options.runner)
    : platform === "linux"
      ? new LinuxSecretServiceCredentialBackend(options.runner)
      : platform === "win32"
        ? new WindowsCredentialManagerBackend(options.runner)
        : new UnavailableCredentialBackend(`${platform} credential store`);
  const home = options.homeDirectory ?? homedir();
  const fallbackDirectory = platform === "win32"
    ? windowsPath.join(home, "AppData", "Local", "moodle-cli", "credentials")
    : join(home, ".config", "moodle-cli", "mcp", "credentials");
  const fallback = platform === "win32"
    ? new WindowsDpapiFileCredentialBackend(fallbackDirectory, options.runner)
    : new PrivateFileCredentialBackend(fallbackDirectory);
  return new SafeCredentialStore(preferred, fallback, platform !== "win32");
}

function parseCredentials(value: string): DeploymentCredentials {
  const parsed: unknown = JSON.parse(value);
  if (!parsed || typeof parsed !== "object") {
    throw new Error("Stored Moodle MCP credentials are invalid");
  }
  const credentials = parsed as Partial<DeploymentCredentials>;
  if (
    typeof credentials.mcpAccessToken !== "string"
    || typeof credentials.sessionSyncToken !== "string"
    || typeof credentials.sessionEncryptionKey !== "string"
  ) {
    throw new Error("Stored Moodle MCP credentials are invalid");
  }
  return {
    mcpAccessToken: credentials.mcpAccessToken,
    sessionSyncToken: credentials.sessionSyncToken,
    sessionEncryptionKey: credentials.sessionEncryptionKey,
    ...(typeof credentials.previousSessionEncryptionKey === "string" ? { previousSessionEncryptionKey: credentials.previousSessionEncryptionKey } : {}),
    ...(typeof credentials.previousMcpAccessToken === "string"
      ? { previousMcpAccessToken: credentials.previousMcpAccessToken }
      : {}),
    ...(typeof credentials.previousSessionSyncToken === "string"
      ? { previousSessionSyncToken: credentials.previousSessionSyncToken }
      : {}),
    ...(typeof credentials.previousTokensExpireAt === "number" && Number.isFinite(credentials.previousTokensExpireAt)
      ? { previousTokensExpireAt: credentials.previousTokensExpireAt }
      : {}),
  };
}

function powershellArgs(script: string): string[] {
  return ["-NoProfile", "-NonInteractive", "-Command", script];
}

function macosKeychainInput(
  operation: "read" | "write" | "delete",
  profile: string,
  credentials?: DeploymentCredentials,
): string {
  return JSON.stringify({
    operation,
    service: SERVICE,
    profile,
    ...(credentials ? { credentials: JSON.stringify(credentials) } : {}),
  });
}

function windowsCredentialInput(profile: string, credentials?: DeploymentCredentials): string {
  return JSON.stringify({
    service: SERVICE,
    profile,
    ...(credentials ? { credentials: JSON.stringify(credentials) } : {}),
  });
}

function windowsDpapiInput(path: string, credentials?: DeploymentCredentials): string {
  return JSON.stringify({
    path,
    ...(credentials ? { credentials: JSON.stringify(credentials) } : {}),
  });
}

function validateProfile(profile: string): void {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(profile)) {
    throw new Error("Invalid Moodle MCP profile name");
  }
}

function commandNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function commandExitCode(error: unknown): number | null {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "number"
    ? error.code
    : null;
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
