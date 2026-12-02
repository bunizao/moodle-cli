// The runtime-neutral Moodle client, published as `moodle-cli/core` for other Workers and Node
// programs. Pass the MoodleSession cookie; it resolves sesskey and the user itself.
export {
  createMoodleClientCore,
  MoodleClientCore,
  MoodleClientCoreApiError,
  MoodleClientCoreError,
  type MoodleClientCoreOptions,
  type MoodleSessionCookie,
} from "./moodle-client-core.js";
export { hasGrade } from "./grades.js";
export type { Assignment, Course, CourseGrades, GradeItem, TodoItem, UserInfo } from "./models.js";

// The Operation catalog (unicorn ADR-0054): every Moodle action with its schemas, run against a
// gateway over the client above. `createMoodleGateway(createMoodleClientCore(origin, options))`
// works on any runtime; submit needs a gateway with submitAssignment, which only the CLI has.
export { moodleCatalog } from "./operations.js";
export { intentContracts, type ToolName as MoodleOperationName } from "./intent-contract.js";
export { createIntentService, type IntentService } from "./intents.js";
export {
  createMoodleGateway,
  MoodleGatewayError,
  MAX_MCP_FILE_BYTES,
  type GatewayHooks,
  type MoodleClientPort,
  type MoodleFile,
  type MoodleGateway,
} from "./mcp/gateway.js";
export { ReferenceError as MoodleReferenceError } from "./resolve.js";

// Runtime-neutral sign-in: exchange a Moodle mobile-app token for a browser session, as the
// Worker does after a remote-browser sign-in. Browser cookies, CDP and Okta are Node-only and
// ship as `moodle-cli/sign-in`.
export {
  fetchMobileToken,
  fetchPublicConfig,
  mintSessionFromMobileToken,
  parseLaunchToken,
  readSiteAuthProfile,
  type AppLogin,
  type MintedSession,
  type MobileToken,
  type SessionRenewal,
  type SiteAuthProfile,
} from "./mobile-login-core.js";
