/**
 * Test helper: connect a real MCP client to the server over an in-memory
 * transport, so a test calls a tool exactly the way an agent would — through
 * the protocol, the input schema and the handler — without spawning a process.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema, type ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import { server } from "../server.js";

/** The person at the client: given the question the server asks, what they choose. */
export type Person = (question: string) => ElicitResult | Promise<ElicitResult>;

/** A person who approves whatever they are asked. */
export const approves: Person = () => ({ action: "accept", content: { approve: true } });
/** A person who says no. */
export const declines: Person = () => ({ action: "decline" });

export interface ToolResult {
  /** Whether the tool reported a failure (`isError`). */
  isError: boolean;
  /** The text the tool returned. */
  text: string;
  /** The text parsed as JSON; throws if the tool did not return JSON. */
  json<T = Record<string, unknown>>(): T;
}

export interface Connection {
  client: Client;
  /** Every question the server asked the person, in order. */
  questions: string[];
  call(name: string, args?: Record<string, unknown>): Promise<ToolResult>;
  close(): Promise<void>;
}

/**
 * Connect a client. With `person`, the client can ask a person (it declares
 * MCP form elicitation) and `person` answers; without it, it cannot, as many
 * clients cannot.
 */
export async function connect(options: { person?: Person } = {}): Promise<Connection> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const { person } = options;
  const questions: string[] = [];
  const client = new Client(
    { name: "avakit-mcp-tests", version: "0.0.0" },
    person ? { capabilities: { elicitation: { form: {} } } } : undefined,
  );
  if (person) {
    client.setRequestHandler(ElicitRequestSchema, async (request) => {
      const { message } = request.params;
      questions.push(message);
      return person(message);
    });
  }
  await client.connect(clientSide);
  return {
    client,
    questions,
    call: async (name, args = {}) => {
      const result = await client.callTool({ name, arguments: args });
      const parts = result.content as { type: string; text?: string }[];
      const text = parts.map((part) => part.text ?? "").join("\n");
      return { isError: result.isError === true, text, json: () => JSON.parse(text) };
    },
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}
