import { MoodleGatewayError, type MoodleGateway } from "../mcp/gateway.js";
import { createMoodleMcpServer, type MoodleMcpServer } from "../mcp/server.js";
import {
  createDurableObjectBrokerApi,
  createWorkerHandler,
  type MoodleMcpServerLike,
  type WorkerEnv,
  type WorkerHandler,
} from "./http.js";

export { AuthBroker } from "./auth-broker.js";
export { SessionBroker } from "./session-broker.js";

let edgeStatelessServer: MoodleMcpServer | undefined;

function getEdgeStatelessServer(): MoodleMcpServer {
  if (!edgeStatelessServer) {
    const fail = async (): Promise<never> => {
      throw new MoodleGatewayError("auth", "This edge handler only serves stateless MCP methods.");
    };
    const readOnlyStub: MoodleGateway = {
      getUser: fail,
      getOverview: fail,
      getDue: fail,
      listCourses: fail,
      getCourse: fail,
      listActivities: fail,
      getActivity: fail,
      getQuizAttempt: fail,
      getGrades: fail,
      listForums: fail,
      searchForums: fail,
      getThread: fail,
      getFile: fail,
      listThreads: fail,
      listNewsForums: fail,
    };
    edgeStatelessServer = createMoodleMcpServer(readOnlyStub);
  }
  return edgeStatelessServer;
}

function isEdgeStatelessMcpRequest(body: unknown): boolean {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return false;
  const record = body as Record<string, unknown>;
  const method = record.method;
  if (typeof method !== "string") return false;
  if (method === "ping" || method === "tools/list") return true;
  // JSON-RPC notifications (no id, e.g. notifications/initialized) never read session state.
  return !("id" in record) || record.id === undefined;
}

const worker = createWorkerHandler({
  mcpServer: (env) => ({
    handle(body, context) {
      if (isEdgeStatelessMcpRequest(body)) {
        return getEdgeStatelessServer().handle(body, context);
      }
      if (!env.SESSION_BROKER) throw new Error("The session broker binding is unavailable.");
      return createDurableObjectBrokerApi(env.SESSION_BROKER).handleMcp(body, context);
    },
  }),
});

export default worker;

export function createWorkerEntrypoint(
  mcpServer: MoodleMcpServerLike | ((env: WorkerEnv) => MoodleMcpServerLike),
): WorkerHandler {
  return createWorkerHandler({ mcpServer });
}
